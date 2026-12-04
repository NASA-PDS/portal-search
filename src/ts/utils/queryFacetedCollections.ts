import fetch from 'cross-fetch'

import { pick } from 'lodash-es'

import {
  Params,
  PdsCmrParams,
  QueryResult
} from '../../types/global'
import {
  formatSearchResults,
  convertPdsDataToAppData,
  convertPdsFacetDataToAppFacetData,
  formatIdentifierNameResults,
  organizeIdsByRefName,
  mapFilterIdsToName,
  mapPageType,
  formatFilterQueries,
  formatFacetFields,
  formatPortalFacetFields,
  mergeFacetCounts,
  withSelectedFilters,
  facetValues,
  FILTER_GROUPS,
  SolrFacetResponse
} from './pds/searchUtils'
import { IdentifierNameDoc } from '../../types/solrSearchResponse'
import { SolrIdentifierNameResponse } from '../../types/solrSearchResponseExpected'

const validParameters = [
  'bounding_box',
  'data_center_h',
  'granule_data_format_h',
  'horizontal_data_resolution_range',
  'keyword',
  'page_num',
  'page_size',
  'platforms_h',
  'latency',
  'processing_level_id_h',
  'science_keywords_h',
  'sort_key',
  'temporal'
] as const

/**
* Calculates Solr pagination parameters.
 * @param {number} pageNumber - The current page (1-indexed).
 * @param {number} pageSize - Number of results per page.
 * @returns {object} An object containing the 'start' and 'rows' for Solr.
 */
const getSolrPagination = (pageNumber: number, pageSize: number) => {
  // Defensive check: ensure page is at least 1 and treat as integer
  const page = Math.max(1, Math.floor(pageNumber))
  const size = Math.floor(pageSize)

  return {
    start: (page - 1) * size,
    rows: size
  }
}

/**
 * Queries collections with facets in UMM-C format
 * @param {object} queryParams The query params in CMR's format
 * @returns {Promise<Response>} The response from the CMR
 */
export const queryFacetedCollections = async (params: Params): Promise<QueryResult> => {
  // Problem:
  //   1. GraphQL has the fields of UMM but can't use URLs supplied by facets
  //   2. UMM-JSON has the fields of UMM and can use URLs from facets but can't return facets
  //   3. Atom+JSON can use URLs from facets and return facets but doesn't have all the fields of UMM
  //
  // CMR issues filed. Workaround: We need to fire two queries and combine them, one to get facets
  // from Atom+JSON and one to get collection results from UMM-JSON

  const cmrParams = pick(params, validParameters)

  console.log('cmrParams', cmrParams)

  const formattedQuery = formatFilterQueries(params as PdsCmrParams)

  // Keyword is sent to Solr exactly as typed (no added wildcards); relevance is handled server side
  const keyword = cmrParams.keyword?.trim()

  // Keyword logic
  let pdsUrl = 'https://pds.nasa.gov/services/search/search?wt=json&qt=keyword&q='
  if (keyword) {
    pdsUrl += encodeURIComponent(keyword)
  }

  pdsUrl += formattedQuery

  let pageSize = 10
  if (cmrParams.page_size) {
    pageSize = cmrParams.page_size
  }

  let pageNum = 1
  if (cmrParams.page_num) {
    pageNum = cmrParams.page_num
  }

  const pagination = getSolrPagination(pageNum, pageSize)
  pdsUrl += `&start=${pagination.start}&rows=${pagination.rows}`

  if (cmrParams.sort_key && cmrParams.sort_key === 'alpha') {
    pdsUrl += '&sort=title asc'
  }

  console.log('pdsUrl', pdsUrl)

  const pdsRes = await fetch(pdsUrl)
  if (pdsRes.status >= 400) {
    throw new Error('Bad response from server')
  }

  const pdsResponse = await pdsRes.json()
  const formattedData = formatSearchResults(pdsResponse)

  console.log('pdsResponse', pdsResponse)
  console.log('formattedData', formattedData)

  const pdsData = convertPdsDataToAppData(formattedData)

  // See docs/solr-contract.md. The facet request counts investigations,
  // instruments and targets against every filter (REQ-9), page type against
  // every filter but its own (REQ-7), and adds a frozen list for each group with
  // selections (REQ-10). Portal records are counted by lid, one request per
  // portal class (REQ-11).
  const selections = params as PdsCmrParams
  const solrUrl = 'https://pds.nasa.gov/services/search/search?wt=json&qt=keyword'
  const facetBaseUrl = `${solrUrl}&rows=0&facet=on&facet.limit=-1&facet.sort=count`
  const facetKeyword = keyword ? encodeURIComponent(keyword) : ''
  const facetCountsUrl = `${facetBaseUrl}&q=${facetKeyword}${formatFacetFields(selections)}${formattedQuery}`

  const portalGroups = ['investigations', 'instruments', 'targets'] as const
  const portalUrls = portalGroups.map((param) => {
    const { portalClass } = FILTER_GROUPS.find((group) => group.param === param)!

    return `${facetBaseUrl}&q=${facetKeyword}&fq=${encodeURIComponent(`data_class:${portalClass}`)}${formattedQuery}${formatPortalFacetFields(selections, param)}`
  })

  // Reference data, unfiltered: turns LIDs into display names
  const nameUrls = ['Investigation', 'Instrument', 'Target'].map((dataClass) => (
    `${solrUrl}&q=data_class:${dataClass}&fl=title,identifier&rows=10000`
  ))

  const responses = await Promise.all(
    [facetCountsUrl, ...portalUrls, ...nameUrls].map(async (url) => {
      const response = await fetch(url)

      return response.clone().json()
    })
  )

  const [
    pdsIdsAndCountsResponse,
    pdsInvestigationPortalsResponse,
    pdsInstrumentPortalsResponse,
    pdsTargetPortalsResponse,
    pdsInvestigationNamesResponse,
    pdsInstrumentNamesResponse,
    pdsTargetNamesResponse
  ] = responses

  console.log('pdsIdsAndCountsResponse', pdsIdsAndCountsResponse)

  const formattedIdsAndCountsData = formatIdentifierNameResults(pdsIdsAndCountsResponse)
  const pageTypeFilterIds: string[] = organizeIdsByRefName(
    formattedIdsAndCountsData,
    'page_type'
  )

  const namesOf = (response: SolrIdentifierNameResponse): IdentifierNameDoc[] => (
    formatIdentifierNameResults(response).response.docs
  )
  const investigationNames = namesOf(pdsInvestigationNamesResponse)
  const instrumentNames = namesOf(pdsInstrumentNamesResponse)
  const targetNames = namesOf(pdsTargetNamesResponse)

  /**
   * Builds the options of one investigation, instrument or target group.
   * Counts are *_ref plus portal counts (LIST-7). An open group lists every
   * counted value (LIST-8); a selected group lists its frozen values, at 0 when
   * they have no current results (LIST-9). Selected values that Solr no longer
   * returns are added back so they can still be deselected (LIST-5).
   */
  const groupOptions = (
    param: typeof portalGroups[number],
    portalsResponse: SolrFacetResponse,
    names: IdentifierNameDoc[]
  ) => {
    const { field } = FILTER_GROUPS.find((group) => group.param === param)!
    const groupSelections = selections[param]

    const counts = mergeFacetCounts(
      facetValues(pdsIdsAndCountsResponse, field),
      facetValues(portalsResponse, 'lid')
    ) as string[]

    const options = groupSelections?.length
      ? mapFilterIdsToName(
        mergeFacetCounts(
          facetValues(pdsIdsAndCountsResponse, `frozen.${field}`),
          facetValues(portalsResponse, 'frozen.lid')
        ) as string[],
        names,
        counts
      )
      : mapFilterIdsToName(counts, names)

    return withSelectedFilters(options, groupSelections, names)
  }

  const investigationFilterOptions = groupOptions('investigations', pdsInvestigationPortalsResponse, investigationNames)
  const instrumentFilterOptions = groupOptions('instruments', pdsInstrumentPortalsResponse, instrumentNames)
  const targetFilterOptions = groupOptions('targets', pdsTargetPortalsResponse, targetNames)
  const pageTypeFilterOptions = withSelectedFilters(
    mapPageType(pageTypeFilterIds),
    selections.page_types
  )

  // Provide status / message / headers from the facets query unless collections failed

  const result: QueryResult = {
    status: 200,
    message: '',
    headers: {
      'cmr-hits': pdsData['cmr-hits'] // This is expected a function. Either change the top to not treat as get function or make this have a get by parameter function
    },
    query: 'page_num=1&page_size=10&consortium=EOSDIS&sort_key[]=-score&sort_key[]=-create-data-date'
  }

  const pdsFacetData = convertPdsFacetDataToAppFacetData(
    pageTypeFilterOptions,
    investigationFilterOptions,
    instrumentFilterOptions,
    targetFilterOptions,
    params as PdsCmrParams
  )

  const pdsPromisedFacetData = Promise.resolve<any>(pdsFacetData)
  const pdsPromisedData = Promise.resolve<any>(pdsData)

  try {
    result.data = await pdsPromisedData
    result.facetData = await pdsPromisedFacetData
  } catch (e) {
    console.warn('Unable to parse JSON', e)
  }

  return result
}
