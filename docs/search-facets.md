# How Search Facets Update

This document explains how the search page builds its facets (Page Type, Investigations, Instruments, Targets) and how selecting a value narrows the other facets ([#31](https://github.com/NASA-PDS/portal-search/issues/31)).

It also covers how facet values are ordered and how selected values stay visible when they have no matches.

The exact rules and their tests are in [solr-contract.md](solr-contract.md). Change that file first when changing this logic.

Code:
- `formatFilterQueries`, `formatFacetFields` and `FILTER_GROUPS` in `src/ts/utils/pds/searchUtils.ts`
- `sortByCountThenName` and `withSelectedFilters` in `src/ts/utils/pds/searchUtils.ts`
- The facet-count request in `queryFacetedCollections` (`src/ts/utils/queryFacetedCollections.ts`)

All data comes from the PDS Search API (`https://pds.nasa.gov/services/search/search`).

---

## The rule

> Each facet is counted against the keyword and **every selected filter except its own**.

So when you select a value:
- the **other** facets narrow to values that appear in the matching products, and
- the facet you selected from **keeps all its values**, so you can add more to the selection.

---

## The filter groups

Defined in `FILTER_GROUPS`:

| URL param        | Solr field          | Tag     |
|------------------|---------------------|---------|
| `page_types`     | `page_type`         | `ptype` |
| `investigations` | `investigation_ref` | `inv`   |
| `instruments`    | `instrument_ref`    | `ins`   |
| `targets`        | `target_ref`        | `tar`   |

The tags match the URL keys used by the Drupal home search.

---

## How it works

Every search (each keyword change or facet click) calls `queryFacetedCollections`, which sends two kinds of request.

### 1. Filter queries (shared by both requests)

`formatFilterQueries` builds one **tagged** `fq` per group that has selections. The values in a group are OR'd, and each value also matches the context product itself through `identifier`:

```
fq={!tag=tar}target_ref:"urn:...:satellite.earth.moon" OR identifier:"urn:...:satellite.earth.moon"
fq={!tag=inv}investigation_ref:"urn:...:mission.lunar_reconnaissance_orbiter" OR identifier:"urn:..."
```

Solr ANDs separate `fq` params, so:
- **within a group:** Moon OR Mars
- **across groups:** (Moon OR Mars) AND LRO

Groups with no selections are skipped. Every `fq` is URL-encoded.

### 2. Results request

```
?wt=json&qt=keyword&q=<keyword>&fq=...&fq=...&start=...&rows=...
```

Solr ignores tags here. The results are filtered by every selection.

### 3. Facet-count request

```
?wt=json&qt=keyword&rows=0&facet=on&facet.limit=-1&facet.sort=count
 &q=<keyword>
 &facet.field={!ex=ptype}page_type
 &facet.field={!ex=inv}investigation_ref
 &facet.field={!ex=ins}instrument_ref
 &facet.field={!ex=tar}target_ref
 &fq=...&fq=...
```

`{!ex=tag}` tells Solr to drop the filter carrying that tag **only while counting that field**. All four excludes are always sent. An exclude for a group with no selections does nothing.

Solr still returns each field under its plain name (`target_ref`, etc.), so the parsing code (`organizeIdsByRefName`, `mapFilterIdsToName`, `mapPageType`) is unchanged.

### 4. Display names

The three reference-data requests (`q=data_class:Investigation|Instrument|Target`) are not filtered. They only turn LIDs into readable names. A facet value with no matching reference title is not shown, unless it is selected (see [Selected values with no matches](#selected-values-with-no-matches)).

---

## Ordering

Facet values are listed by **number of hits, most first**. Equal counts are ordered by display name.

- The facet-count request sends `facet.sort=count`.
- `mapFilterIdsToName` and `mapPageType` then sort their results with `sortByCountThenName`: count descending, ties by `name.localeCompare`.

Solr alone isn't enough. It breaks ties by its index order, which is the raw identifier (URN), not the display name.

Before this, no `facet.sort` was sent. With `facet.limit=-1`, Solr defaults to index order, so values were sorted by URN. That only looked roughly alphabetical: for example, every `individual.*` investigation came before every `mission.*` one.

Counts depend on the other selections, so values can move as filters change.

---

## Selected values with no matches

### The problem

The `qt=keyword` handler only returns facet values with **at least one hit**. An explicit `facet.mincount=0` would return every value in the index (about 2,800 targets), so that is not an option.

Because each facet is counted against the *other* groups' filters, a selected value can drop to zero hits and disappear from its own facet. Live API, targets Moon + Mars, then investigation LRO:

| Selection           | Products | Mars in Targets | LRO in Investigations |
|---------------------|---------:|-----------------|-----------------------|
| Moon + Mars, LRO    | 926      | missing         | 925                   |
| Mars, LRO           | 0        | missing         | missing               |

- As soon as LRO is selected, Targets is counted against LRO only, and LRO has no Mars data, so Mars is not returned.
- After Moon is deselected, the Mars + LRO combination has no matches, so neither selected value is returned.

`convertPdsFacetDataToAppFacetData` only builds checkboxes for values it is given. Without a fix, a selected value with no matches has no checkbox and no remove link, while its filter is still in the URL and still filters the results.

### The fix

`queryFacetedCollections` passes each facet's options through `withSelectedFilters` before building the facet data. For every value selected in that group (from the URL params):

1. If Solr returned it, it is kept with its count.
2. If not, it is added with a count of `0`:
   - **Identifier:** the selected value exactly as it appears in the URL, so `checkIfAdded` marks it applied and `generateLinks` gives it a **remove** link.
   - **Name:** the reference title (matched on the LID, before `::`). Page types use the value itself. With no title, the identifier is shown, so the value never disappears.
3. Selected values are listed **first** (by count, then name), followed by the rest in count order, so they aren't lost in long lists like Targets.

---

## Example

Counts from the live API (November 2026):

| Selection   | Products | Page Type | Investigations | Instruments | Targets     |
|-------------|---------:|----------:|---------------:|------------:|------------:|
| none        | 17,064   | 9         | 206            | 1,184       | 2,581       |
| Moon        | 1,582    | 5         | 48             | 250         | 2,581 (all) |
| LRO         | 923      | 4         | 206 (all)      | 14          | 1           |
| Moon + LRO  | 920      | 4         | 48             | 14          | 1           |

With **Moon + LRO**:
- **Targets** is filtered by LRO only (its own Moon filter is excluded).
- **Investigations** is filtered by Moon only.
- **Instruments** and **Page Type** are filtered by Moon **and** LRO.

---

## Compared with the Drupal home search

The Drupal home search (`PdsHomeForm.php`) narrows facets by reloading the page and making one facet request per selected group. This app follows the same idea with one request, and fixes three differences:

| Behaviour                          | Drupal home search                   | This app                       |
|------------------------------------|--------------------------------------|--------------------------------|
| Selected facet keeps its values    | First selected group only            | Every facet                    |
| Narrowing across groups            | Only by the group processed before   | Cumulative (all other groups)  |
| Depends on URL order               | Yes                                  | No                             |
| Keyword narrows facets             | No (`q` is empty)                    | Yes                            |
| Facet requests per search          | 1 + one per selected group           | 1                              |

---

## Tests

`src/ts/utils/__tests__/formatFilterQueries.test.ts` covers the tagged `fq` format, OR within a group, one `fq` per group, URL encoding, and that every exclude tag in `formatFacetFields` matches a filter tag.

`src/ts/utils/__tests__/withSelectedFilters.test.ts` covers adding back missing selections (count `0`, display name or identifier fallback, no duplicates, selected first). It also replays the Moon + Mars → LRO → deselect Moon sequence above, checking that Mars and LRO stay applied with remove links.

To add a new facet group:
1. Add it to `FILTER_GROUPS` with a unique tag. `formatFilterQueries` and `formatFacetFields` both pick it up from there.
2. Add its URL param to `PdsCmrParams`.
3. Read and display it in `queryFacetedCollections` (`organizeIdsByRefName`) and `convertPdsFacetDataToAppFacetData`.
4. Wrap its options in `withSelectedFilters` in `queryFacetedCollections`, so its selected values stay visible.
