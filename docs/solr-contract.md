# Solr Logic Contract

This file is the agreed description of how the search page turns its URL into
Solr requests, and how it turns Solr's answers into the facet lists. It
describes the **current** behaviour.

Every rule has an ID (`URL-1`, `REQ-4`, …). The test for a rule starts with the
same ID, in `src/ts/utils/__tests__/solrContract.test.ts`. The tests start from
a page URL, run the real code, and check the exact Solr requests and facet
lists. Solr responses are canned, so the tests never touch the network.

```sh
npx vitest run src/ts/utils/__tests__/solrContract.test.ts
```

## Changing the logic

1. **Propose:** edit the rule(s) here first, and add or change the cases in
   [Test cases](#test-cases). Mark the change in the PR description, for
   example "REQ-6: groups are now …".
2. **Pin it:** update the matching tests so they describe the new behaviour.
   They should fail against the old code.
3. **Implement:** change the code until the contract tests pass.
4. **Review:** any other contract test that fails is a behaviour change nobody
   asked for. Either fix the code, or add that rule to the proposal.

Rules marked *(known limit)* or *(open question)* are pinned as they behave
today. They are not necessarily intended behaviour.

Related docs: [search-facets.md](search-facets.md) explains the facet design
in more depth. [home-search.md](home-search.md) describes the Drupal home search, which hands off to
this page.

---

## Overview

```
 page URL  ?keyword=…&page_types[0][topic]=…&targets[0][topic]=…
     │
     │  DataCatalog: parseCollectionsQuery(location.search)        URL-1..3
     ▼
 params { keyword, page_types, investigations, instruments, targets,
          page_num, page_size, sort_key }
     │
     │  queryFacetedCollections(params)
     │    formatFilterQueries → one tagged fq per selected group  REQ-4..6, 8
     ▼
 1. results request          q + fq + start/rows (+ sort)          REQ-1..3
 2. facet-count request      q + fq + 4 facet fields with ex tags  REQ-1, 2, 7
 3. 3 name-lookup requests   data_class:Investigation|Instrument|Target
     │
     │  mapFilterIdsToName / mapPageType   names, drop unnamed,   LIST-1..4
     │                                      sort by count
     │  withSelectedFilters                 keep selected values  LIST-5, 6
     │  convertPdsFacetDataToAppFacetData   checkboxes + links    LINK-1..4
     ▼
 facet lists (Page Types, Investigations, Instruments, Targets)
     │
     │  checkbox click → its link → setQueryString → new page URL
     └──────────────────────────────────────────────► back to the top
```

---

## 1. URL → parameters

`DataCatalog` reads `location.search` and parses it with
`parseCollectionsQuery` (the `qs` library). The result is the input to
everything else.

| URL parameter | Parsed as | Used for |
|---|---|---|
| `keyword` | string, exactly as typed | `q` in results and facet requests |
| `page_types[n][topic]` | `[{ topic }]` | `page_type` filter |
| `investigations[n][topic]` | `[{ topic }]` | `investigation_ref` filter |
| `instruments[n][topic]` | `[{ topic }]` | `instrument_ref` filter |
| `targets[n][topic]` | `[{ topic }]` | `target_ref` filter |
| `page_num`, `page_size` | strings | `start`, `rows` |
| `sort_key` | string | `sort=title asc` when `alpha` |

- **URL-1:** selections are arrays of `{ topic }`. The keyword is kept exactly as typed, spaces included. Trimming happens later (REQ-2).
- **URL-2:** `page_num`, `page_size` and `sort_key` stay strings.
- **URL-3** *(known limit)*: `qs` builds arrays only up to index 20. `targets[21][topic]` parses as an object, which the filter code can't handle. In practice a group breaks at its 22nd selection.

When the user types a keyword, the form submits it, drops `page_num` and
empty values, and writes the new URL. Facet clicks follow a link (section 4);
`setQueryString` adds the current keyword back and goes to page 1.

---

## 2. Requests

All requests go to `https://pds.nasa.gov/services/search/search` with
`wt=json&qt=keyword`.

- **REQ-1:** every page load makes exactly **5 requests**: results first, then facet counts and the 3 name lookups in parallel:

  ```
  1. ?wt=json&qt=keyword&q=<keyword>[&fq=…]&start=<s>&rows=<r>[&sort=title asc]
  2. ?wt=json&qt=keyword&rows=0&facet=on&facet.limit=-1&facet.sort=count&q=<keyword>
       &facet.field={!ex=ptype}page_type
       &facet.field={!ex=inv}investigation_ref
       &facet.field={!ex=ins}instrument_ref
       &facet.field={!ex=tar}target_ref
       [&fq=…]
  3. ?wt=json&qt=keyword&q=data_class:Investigation&fl=title,identifier&rows=10000
  4. ?wt=json&qt=keyword&q=data_class:Instrument&fl=title,identifier&rows=10000
  5. ?wt=json&qt=keyword&q=data_class:Target&fl=title,identifier&rows=10000
  ```

- **REQ-2:** the keyword is trimmed and sent **as typed**: no wildcards added, URL-encoded. It goes to both the results and facet requests, so the keyword narrows the facets. A blank keyword is sent as an empty `q`.
- **REQ-3:** `start = (page_num − 1) × page_size` and `rows = page_size` (default page 1, size 10). `sort_key=alpha` adds `sort=title asc`. Any other value sends no sort, so Solr ranks by relevance.
- **REQ-4:** a selected group becomes **one** `fq`, tagged with the group's tag. Each value matches records that refer to it **or** the record that *is* it (the context product):

  ```
  fq={!tag=tar}target_ref:"<moon>" OR identifier:"<moon>"
  ```

- **REQ-5:** values within a group are ORed in that one `fq`.
- **REQ-6:** groups are ANDed (one `fq` each). The `fq`s are always in the order page types, investigations, instruments, targets, whatever the URL order. The results and facet requests get the identical `fq`s.
- **REQ-7:** each facet field excludes **only its own** group's filter (`{!ex=tag}`). All four excludes are always sent; an exclude with no matching filter does nothing. So each facet is counted against the keyword and every *other* group's selections.

  | Group | URL param | Solr field | Tag |
  |---|---|---|---|
  | Page Types | `page_types` | `page_type` | `ptype` |
  | Investigations | `investigations` | `investigation_ref` | `inv` |
  | Instruments | `instruments` | `instrument_ref` | `ins` |
  | Targets | `targets` | `target_ref` | `tar` |

- **REQ-8:** a page type is sent exactly as in the URL (`target portal`). Solr matches it case-insensitively (S-2). Like every group, its `fq` also includes `identifier:"<value>"`, which never matches a page type but is harmless.

---

## 3. Facet lists

Built from the facet-count response (request 2) and the name lookups
(requests 3–5).

- **LIST-1:** values are ordered by **count, most first**; equal counts are ordered by display name (`localeCompare`).
- **LIST-2:** investigation, instrument and target values are shown only if the name lookup has a title for them. Others are dropped. For example, `target_ref` contains some `instrument_host` LIDs, which have no Target title.
- **LIST-3:** names are looked up by LID (the value before `::`). The value itself, used in links, keeps any `::version` suffix.
- **LIST-4:** page type values are shown as Solr returns them (lowercase, for example `target portal`), with no name lookup.
- **LIST-5:** a selected value that Solr does not return is still listed, with count `0`, checked, and with its remove link. This happens because Solr omits zero-count values (S-1). Without this rule, the filter would stay active with no checkbox to remove it.
- **LIST-6:** selected values are listed first (by count, then name), then the rest by count.
- **LIST-7** *(open question, see Q-1)*: when the only results are records with no `*_ref` fields, those facets are empty. Example: page type Target Portal.

---

## 4. Links (what a checkbox click does)

Each checkbox carries the URL of the next page (`generateLinks`):

- **LINK-1:** an unselected value links to the current selections **plus** itself.
- **LINK-2:** a selected value links to the current selections **minus** itself, with indexes renumbered from 0.
- **LINK-3:** links contain only the four selection groups, always in the order page types, investigations, instruments, targets. They never carry `keyword`, `page_num`, `page_size` or `sort_key`. `setQueryString` adds the keyword back, and the page resets to 1.
- **LINK-4:** removing the last selection links to `?`, a page with no filters (just the keyword), which gives the same facet lists as a fresh page load.

Link format: `?&page_types[0][topic]=…&investigations[0][topic]=…&targets[0][topic]=…`

---

## Test cases

### Offline (pinned by the contract tests)

| ID | Page URL (decoded) | Expected |
|---|---|---|
| REQ-1 | *(empty)* | the 5 requests in REQ-1, no `fq` |
| REQ-2 | `?keyword=  mars rover* ` | `q=mars rover*` in results and facets |
| REQ-3 | `?page_num=3&page_size=25&sort_key=alpha` | `start=50&rows=25&sort=title asc` |
| REQ-4 | `?targets[0][topic]=<moon>` | one `fq`: `{!tag=tar}target_ref:"<moon>" OR identifier:"<moon>"` |
| REQ-5 | `?targets[0][topic]=<moon>&targets[1][topic]=<mars>` | one `fq` with Moon OR Mars |
| REQ-6 | targets, instruments, investigations, page_types (in that URL order) | 4 `fq`s in order ptype, inv, ins, tar |
| REQ-8 | `?page_types[0][topic]=target portal` | `{!tag=ptype}page_type:"target portal" OR identifier:"target portal"` |
| CASE-H1 | home search hand-off: `?keyword=moon&targets[0][topic]=<moon>&investigations[0][topic]=<lro>&page_types[0][topic]=data` | `q=moon`, `fq`s for data, LRO, Moon |
| LIST-1 | facet returns Venus 5, Moon 9, Mars 5 | Moon, Mars, Venus |
| LIST-2 | facet returns Moon 9, `instrument_host:spacecraft.lro` 7 | Moon only |
| LIST-3 | facet returns `<mars>::1.3` | shown as Mars, link uses `<mars>::1.3` |
| LIST-5 | Mars + LRO selected, Solr returns neither | Mars and LRO listed at 0, checked, removable |
| LIST-6 | Venus selected; Moon 9, Mars 5, Venus 1 | Venus, Moon, Mars |
| LIST-7 | `?keyword=mars&page_types[0][topic]=target portal` | Targets, Investigations, Instruments empty |
| LINK-1 | Moon selected, LRO unselected | LRO links to `?&investigations[0][topic]=<lro>&targets[0][topic]=<moon>` |
| LINK-2 | Moon + Mars selected | Moon links to `?&targets[0][topic]=<mars>` |
| LINK-4 | only Moon selected | Moon links to `?` |

### Live data (to check by hand against the API)

These come from `home-search.md` and recent investigations. The counts change as
data is added, so they are not in the automated tests. Measured
2026-12-03 unless noted.

| ID | Selection | Results | Page types | Investigations | Instruments | Targets |
|---|---|---:|---:|---:|---:|---:|
| CASE-L1 | nothing (home-search.md, Nov 2026) | 17,064 | 9 | 206 | 1,184 | 2,581 |
| CASE-L2 | target Moon (home-search.md, Nov 2026) | 1,582 | 5 | 48 | 250 | 2,581 (all, own filter excluded) |
| CASE-L3 | Moon + LRO (search-facets.md) | 920 | 4 | 48 | 14 | 1 |
| CASE-L4 | keyword `mars` | 4,732 | 9 | 57 | 358 | 128 |
| CASE-L5 | keyword `mars` + page type Target Portal | 10 | 9 | 0 | 0 | 0 |
| CASE-L6 | keyword `mars` + target Mars | 2,548 | 5 | 34 | 240 | 128 |
| CASE-L7 | targets Moon + Mars, investigation LRO | 926 | – | LRO 925 | – | Mars missing → listed at 0 (LIST-5) |
| CASE-L8 | target Mars, investigation LRO | 0 | – | LRO missing → 0 | – | Mars missing → 0 |

In CASE-L6, the results include the Mars Target Portal record itself (through
`identifier`, REQ-4), but the Targets facet doesn't count it (Q-1).

---

## Solr data assumptions

The code relies on these facts about the PDS Search API. The offline tests
can't check them. Re-check them by hand when results look wrong. Measured
2026-12-03.

- **S-1:** the `qt=keyword` handler returns only facet values with at least one hit. An explicit `facet.mincount=0` returns every value in the index (about 2,800 targets), so it isn't an option.
- **S-2:** `page_type` matches case-insensitively: `target portal`, `Target Portal` and `TARGET PORTAL` all match 1,566 records. Facet values come back lowercase.
- **S-3:** the name lookups fit their `rows=10000` limit (Target 1,566, Instrument 919, Investigation 154). Each record's first `identifier` is its LID.
- **S-4:** `*_ref` facet values are LIDs without versions (0 versioned values in any of the three fields). LIST-3's `::` handling is defensive.
- **S-5:** portal records describe a context product. Most don't carry `*_ref` fields of their own:

  | Page type | Records | with `target_ref` | with `investigation_ref` | with `instrument_ref` |
  |---|---:|---:|---:|---:|
  | data | 11,961 | 9,627 | 10,519 | 9,589 |
  | resource | 1,417 | 755 | 1,174 | 859 |
  | tool | 93 | 42 | 41 | 36 |
  | target portal | 1,566 | 0 | 0 | 0 |
  | instrument portal | 919 | 0 | 0 | 0 |
  | investigation portal | 154 | 122 | 0 | 127 |
  | instrument host portal | 142 | 116 | 142 | 132 |
  | facility portal | 109 | 0 | 44 | 70 |
  | telescope portal | 160 | 0 | 0 | 135 |

---

## Compared with the Drupal home search (home-search.md)

The home search hands off to this page with the same `page_types` /
`investigations` / `instruments` / `targets` parameters (CASE-H1), but its
dropdowns follow different rules:

| Behaviour | Home search | This page |
|---|---|---|
| Narrowing across groups | only by the group processed just before | every other group (REQ-7) |
| Depends on URL order | yes | no (REQ-6) |
| Keyword narrows facets | no (`q` is empty) | yes (REQ-2) |
| Selected facet keeps its values | first selected group only | every facet (REQ-7) |
| Option order | display name (natural, case-insensitive) | count, then name (LIST-1) |
| Page type label | capitalized (`Target Portal`) | as returned (`target portal`, LIST-4) |
| Counts shown | no | yes |
| Selected value with no matches | — | kept at 0 (LIST-5) |
| Facet requests per load | 1 + one per selected group | 1 |

---

## Open questions

Not yet decided. Each is pinned as it behaves today.

- **Q-1, portals in facets (LIST-7, CASE-L5/L6).** Target Portal and Instrument Portal records have no `*_ref` fields (S-5). The facets only count `*_ref`, so when these portals are the only results, the other facets are empty. The filters, though, do match portals through `identifier` (REQ-4), so a portal belongs to its target when filtering but not when counting.
  - Possible change: also count portal records under their own facet by LID prefix. Solr supports this, for example `{!ex=tar key=target_lid facet.prefix=urn:nasa:pds:context:target:}lid`, and returned the 10 targets for CASE-L5. PDS3 LIDs (`urn:nasa:pds:context_pds3:…`) would need a second prefix.
- **Q-2, more than 21 selections in one group (URL-3).** Raise the `qs` `arrayLimit`, or cap selections?
- **Q-3, page type labels (LIST-4).** Capitalize them like the home search?
- **Q-4, quoting.** Selected values are put inside `"…"` unescaped. A value containing `"` would break its `fq`. No current LID or page type contains one.
