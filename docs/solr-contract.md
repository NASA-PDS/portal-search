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

The intended behaviour comes from
[portal-wp#119](https://github.com/nasa-pds-engineering-node/portal-wp/issues/119)
(copied in [search-behavior-expectations.md](search-behavior-expectations.md)): a multi-select facet is
**frozen** once a value in it is selected.

One deliberate difference from #119: page type is **multi-select**, like the
other groups (#119 made it single-select). The team chose this after testing,
for consistency.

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

### Change log

| Change | Rules |
|---|---|
| Frozen facet lists and single-select page type (#119). Portals counted under their own value, so Target Portal lists its targets (Sun) | URL-4, REQ-1, REQ-2, REQ-7, REQ-9..11, LIST-7..10, LINK-1, LINK-3, LINK-5, S-6; Q-1 closed |
| Page type is multi-select again and follows the same rules as the other groups: counted against every filter, frozen once selected | REQ-1, REQ-7, REQ-9, LIST-8..10, LINK-1, LINK-5 removed; Q-5 closed |

---

## Overview

```
 page URL  ?keyword=…&targets[0][topic]=…&page_types[0][topic]=…
     │
     │  DataCatalog: parseCollectionsQuery(location.search)        URL-1..4
     ▼
 params { keyword, page_types, investigations, instruments, targets,
          page_num, page_size, sort_key }    (groups in selection order)
     │
     │  queryFacetedCollections(params)
     │    formatFilterQueries → one tagged fq per selected group  REQ-4..6, 8
     ▼
 1. results request         q + fq + start/rows (+ sort)           REQ-1..3
 2. facet request           q + fq + counts + frozen lists         REQ-9, 10
 3. 3 portal requests       q + fq + data_class:<class>, on lid    REQ-11
 4. 3 name lookups          data_class:Investigation|Instrument|Target
     │
     │  counts = refs + portals                                    LIST-7
     │  values = counted (open group) or frozen (selected group)   LIST-8..10
     │  mapFilterIdsToName / mapPageType   names, drop unnamed,    LIST-1..4
     │                                      sort by count
     │  withSelectedFilters                 keep selected values   LIST-5, 6
     │  convertPdsFacetDataToAppFacetData   checkboxes + links     LINK-1..5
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
| `keyword` | string, exactly as typed | `q` in every filtered request |
| `page_types[n][topic]` | `[{ topic }]` | `page_type` filter |
| `investigations[n][topic]` | `[{ topic }]` | `investigation_ref` filter |
| `instruments[n][topic]` | `[{ topic }]` | `instrument_ref` filter |
| `targets[n][topic]` | `[{ topic }]` | `target_ref` filter |
| `page_num`, `page_size` | strings | `start`, `rows` |
| `sort_key` | string | `sort=title asc` when `alpha` |

- **URL-1:** selections are arrays of `{ topic }`. The keyword is kept exactly as typed, spaces included. Trimming happens later (REQ-2).
- **URL-2:** `page_num`, `page_size` and `sort_key` stay strings.
- **URL-3** *(known limit)*: `qs` builds arrays only up to index 20. `targets[21][topic]` parses as an object, which the filter code can't handle. In practice a group breaks at its 22nd selection.
- **URL-4:** the order in which the groups first appear in the URL is the **selection order**: the order in which the user first picked a value in each group. The parsed params keep it, links keep it (LINK-3), and frozen lists depend on it (REQ-10).

When the user types a keyword, the form submits it, drops `page_num` and
empty values, and writes the new URL. Facet clicks follow a link (section 4);
`setQueryString` adds the current keyword back and goes to page 1.

---

## 2. Requests

All requests go to `https://pds.nasa.gov/services/search/search` with
`wt=json&qt=keyword`.

- **REQ-1:** every page load makes exactly **8 requests**: results first, then the facet request, the 3 portal requests and the 3 name lookups in parallel:

  ```
  1. ?wt=json&qt=keyword&q=<keyword>[&fq=…]&start=<s>&rows=<r>[&sort=title asc]
  2. ?wt=json&qt=keyword&rows=0&facet=on&facet.limit=-1&facet.sort=count&q=<keyword>
       &facet.field=page_type                                                 (REQ-9)
       [&facet.field={!ex=… key=frozen.page_type}page_type]                   (REQ-10)
       &facet.field=investigation_ref
       [&facet.field={!ex=… key=frozen.investigation_ref}investigation_ref]   (REQ-10)
       &facet.field=instrument_ref
       [&facet.field={!ex=… key=frozen.instrument_ref}instrument_ref]
       &facet.field=target_ref
       [&facet.field={!ex=… key=frozen.target_ref}target_ref]
       [&fq=…]
  3. ?wt=json&qt=keyword&rows=0&facet=on&facet.limit=-1&facet.sort=count&q=<keyword>
       &fq=data_class:Investigation[&fq=…]
       &facet.field=lid[&facet.field={!ex=… key=frozen.lid}lid]              (REQ-11)
  4. … the same with data_class:Instrument
  5. … the same with data_class:Target
  6. ?wt=json&qt=keyword&q=data_class:Investigation&fl=title,identifier&rows=10000
  7. ?wt=json&qt=keyword&q=data_class:Instrument&fl=title,identifier&rows=10000
  8. ?wt=json&qt=keyword&q=data_class:Target&fl=title,identifier&rows=10000
  ```

  On a fresh page, the portal requests add about 170 KB to the roughly 810 KB that the facet request and name lookups already load.

- **REQ-2:** the keyword is trimmed and sent **as typed**: no wildcards added, URL-encoded. It goes to the results, facet and portal requests, so the keyword narrows the facets. A blank keyword is sent as an empty `q`.
- **REQ-3:** `start = (page_num − 1) × page_size` and `rows = page_size` (default page 1, size 10). `sort_key=alpha` adds `sort=title asc`. Any other value sends no sort, so Solr ranks by relevance.
- **REQ-4:** a selected group becomes **one** `fq`, tagged with the group's tag. Each value matches records that refer to it **or** the record that *is* it (its portal):

  ```
  fq={!tag=tar}target_ref:"<moon>" OR identifier:"<moon>"
  ```

- **REQ-5:** values within a group are ORed in that one `fq`.
- **REQ-6:** groups are ANDed (one `fq` each). The `fq`s are always in the order page types, investigations, instruments, targets, whatever the URL order. The results, facet and portal requests get the identical `fq`s.
- **REQ-7:** each group has a tag, used to exclude its filter from frozen lists (REQ-10). Investigations, instruments and targets also have a portal class (REQ-11):

  | Group | URL param | Solr field | Tag | Portal class |
  |---|---|---|---|---|
  | Page Types | `page_types` | `page_type` | `ptype` | – |
  | Investigations | `investigations` | `investigation_ref` | `inv` | `Investigation` |
  | Instruments | `instruments` | `instrument_ref` | `ins` | `Instrument` |
  | Targets | `targets` | `target_ref` | `tar` | `Target` |

- **REQ-8:** a page type is sent exactly as in the URL (`target portal`). Solr matches it case-insensitively (S-2). Like every group, its `fq` also includes `identifier:"<value>"`, which never matches a page type but is harmless.
- **REQ-9:** every group is always counted against the keyword and **every** filter, its own included (plain `page_type`, `investigation_ref`, …, no exclude). These are the counts shown (LIST-7).
- **REQ-10:** a group with selections also gets a **frozen list** field: the same field under the key `frozen.<field>`, excluding the group's own tag **and the tags of every group selected after it** (URL-4). So it lists the values the group showed when its first value was picked. Example, investigations selected first, then instruments:

  ```
  {!ex=inv,ins key=frozen.investigation_ref}investigation_ref
  {!ex=ins key=frozen.instrument_ref}instrument_ref
  ```

  Page type works the same way. If page type was selected before targets, the frozen Targets list is filtered by it, and the other way round.

- **REQ-11:** portals are counted under their own value. One request per portal class (table in REQ-7) adds an untagged `fq=data_class:<class>` to the same keyword and filters, and facets on `lid`. As in REQ-9 and REQ-10, plain `lid` is counted against every filter, and `{!ex=… key=frozen.lid}lid` (same excludes as REQ-10) is added when the group has selections.

---

## 3. Facet lists

Built from the facet request (2), the portal requests (3–5) and the name
lookups (6–8).

- **LIST-1:** values are ordered by **count, most first**; equal counts are ordered by display name (`localeCompare`).
- **LIST-2:** investigation, instrument and target values are shown only if the name lookup has a title for them. Others are dropped. For example, `target_ref` contains some `instrument_host` LIDs, which have no Target title.
- **LIST-3:** names are looked up by LID (the value before `::`). The value itself, used in links, keeps any `::version` suffix.
- **LIST-4:** page type values are passed on as Solr returns them (lowercase, for example `target portal`), with no name lookup.
- **LIST-5:** a selected value that Solr does not return is still listed, with count `0`, checked, and with its remove link. Solr omits zero-count values (S-1), and a keyword change can drop a value from a frozen list. Without this rule, the filter would stay active with no checkbox to remove it.
- **LIST-6:** selected values are listed first (by count, then name), then the rest by count.
- **LIST-7:** a page type's count is its `page_type` count (REQ-9). The count of an investigation, instrument or target is its `*_ref` count (REQ-9) **plus** its portal count (REQ-11). That is the number of current results that refer to the value **or are** its portal, which is exactly what its filter matches (REQ-4). Example: Sun shows 174, and selecting Sun returns 174 results.
- **LIST-8:** a group with **no** selections lists every value with a count of at least 1 (LIST-7). Example: with only Target Portal selected, Targets lists the 1,566 targets of those portals, each at 1.
- **LIST-9:** a group **with** selections is frozen. It lists the values of its frozen fields (REQ-10, plus the REQ-11 `lid` for portal groups), each with its LIST-7 count, or `0` when no current result has it. Selecting values in later groups changes the counts, not the values (#119). Example: with Target Portal selected, Page Types still lists all 9 page types; Target Portal shows 1,566 and the rest 0.
- **LIST-10:** page types follow LIST-7 to LIST-9 like the other groups, without portal counts.

---

## 4. Links (what a checkbox click does)

Each checkbox carries the URL of the next page (`generateLinks`):

- **LINK-1:** an unselected value, in any group, page type included, links to the current selections **plus** itself.
- **LINK-2:** a selected value links to the current selections **minus** itself, with indexes renumbered from 0.
- **LINK-3:** links contain only the four selection groups, in **selection order** (URL-4). A group that gets its first value is added at the end; a group whose last value is removed is dropped. Links never carry `keyword`, `page_num`, `page_size` or `sort_key`. `setQueryString` adds the keyword back, and the page resets to 1.
- **LINK-4:** removing the last selection links to `?`, a page with no filters (just the keyword), which gives the same facet lists as a fresh page load.
- **LINK-5:** *(removed: page type was single-select. It now follows LINK-1 like every group.)*

Link format: `?&targets[0][topic]=…&investigations[0][topic]=…&page_types[0][topic]=…`

---

## Test cases

### Offline (pinned by the contract tests)

| ID | Page URL (decoded) | Expected |
|---|---|---|
| REQ-1 | *(empty)* | the 8 requests in REQ-1, no `fq`, no frozen fields |
| REQ-2 | `?keyword=  mars rover* ` | `q=mars rover*` in the results, facet and portal requests |
| REQ-3 | `?page_num=3&page_size=25&sort_key=alpha` | `start=50&rows=25&sort=title asc` |
| REQ-4 | `?targets[0][topic]=<moon>` | one `fq`: `{!tag=tar}target_ref:"<moon>" OR identifier:"<moon>"` |
| REQ-5 | `?targets[0][topic]=<moon>&targets[1][topic]=<mars>` | one `fq` with Moon OR Mars |
| REQ-6 | targets, instruments, investigations, page_types (in that URL order) | 4 `fq`s in order ptype, inv, ins, tar |
| REQ-8 | `?page_types[0][topic]=target portal` | `{!tag=ptype}page_type:"target portal" OR identifier:"target portal"` |
| REQ-10 | investigations MSL, then instruments SHERLOC | `{!ex=inv,ins key=frozen.investigation_ref}`, `{!ex=ins key=frozen.instrument_ref}` |
| REQ-10 | instruments SHERLOC, then investigations MSL | `{!ex=inv key=frozen.investigation_ref}`, `{!ex=ins,inv key=frozen.instrument_ref}` |
| REQ-11 | `?targets[0][topic]=<sun>` | Target portal request: `fq=data_class:Target`, the Sun `fq`, `lid` and `{!ex=tar key=frozen.lid}lid` |
| CASE-H1 | home search hand-off: `?keyword=moon&targets[0][topic]=<moon>&investigations[0][topic]=<lro>&page_types[0][topic]=data` | `q=moon`, `fq`s for data, LRO, Moon |
| LIST-1 | facet returns Venus 5, Moon 9, Mars 5 | Moon, Mars, Venus |
| LIST-2 | facet returns Moon 9, `instrument_host:spacecraft.lro` 7 | Moon only |
| LIST-3 | facet returns `<mars>::1.3` | shown as Mars, link uses `<mars>::1.3` |
| LIST-5 | Mars + LRO selected, Solr returns neither | Mars and LRO listed at 0, checked, removable |
| LIST-6 | Venus selected; Moon 9, Mars 5, Venus 1 | Venus, Moon, Mars |
| CASE-P1 | `?page_types[0][topic]=target portal`; no `target_ref`, Target portals Sun and Moon | Targets: Moon (1), Sun (1) |
| CASE-P2 | `?targets[0][topic]=<sun>`; `target_ref` Sun 173, Target portal Sun 1 | Sun (174) |
| CASE-P3 | Target Portal, then Sun | Targets frozen: Sun (1), Moon (0) |
| CASE-119 | #119 scenario 3: investigations MSL + Mars 2020, then instrument SHERLOC | Investigations frozen: Mars 2020 (18), MSL (0), LRO (0); Instruments frozen, SHERLOC (18) first |
| LINK-1 | Moon selected, LRO unselected | LRO links to `?&targets[0][topic]=<moon>&investigations[0][topic]=<lro>` |
| LINK-2 | Moon + Mars selected | Moon links to `?&targets[0][topic]=<mars>` |
| LINK-3 | `?investigations…&targets…` | links keep investigations before targets |
| LINK-4 | only Moon selected | Moon links to `?` |
| LINK-1 | page type data selected | resource links to `?&page_types[0][topic]=data&page_types[1][topic]=resource` |

### Live data (to check by hand against the API)

These come from `home-search.md`, #119 and the portal issue. The counts
change as data is added, so they are not in the automated tests. Measured
2026-12-03 with a script that follows these rules.

| ID | Selection (in order) | Results | Page types | Investigations | Instruments | Targets |
|---|---|---:|---:|---:|---:|---:|
| CASE-L1 | nothing | 17,090 | 9 | 214 | 1,187 | 3,638 |
| CASE-L2 | target Moon | 1,588 | 5 | 50 | 250 | 3,638 (frozen) |
| CASE-L3 | target Moon, then LRO | 926 | 4 | 50 (frozen) | 14 | 3,638 (frozen) |
| CASE-L3b | LRO, then target Moon | 926 | 4 | 214 (frozen) | 14 | 1 (frozen) |
| CASE-L4 | keyword `mars` | 4,732 | 9 | 63 | 369 | 132 |
| CASE-L5 | keyword `mars` + Target Portal | 10 | 9 (frozen) | 0 | 0 | 10 |
| CASE-L6 | keyword `mars` + target Mars | 2,548 | 5 | 35 | 240 | 132 (frozen), Mars (2,548) |
| CASE-L7 | targets Moon + Mars, then LRO | 926 | 4 | 73 (frozen), LRO (926) | 14 | 3,638 (frozen), Mars (0) |
| CASE-L8 | target Mars, then LRO | 0 | 0 | 40 (frozen), LRO (0) | 0 | 3,638 (frozen), Mars (0) |
| CASE-L9 | Target Portal | 1,566 | 9 (frozen) | 0 | 0 | 1,566, Sun (1) |
| CASE-L10 | target Sun | 174 | 4, Target Portal (1) | 17 | 122 | Sun (174) |
| CASE-L11 | Instrument Portal | 919 | 9 (frozen) | 0 | 919 | 0 |
| CASE-L12 | instrument LOLA | 19 | 5, Instrument Portal (1) | 2 | LOLA (19) | 1 |
| CASE-L13 | Investigation Portal | 154 | 9 (frozen) | 154 | 705 | 159 |
| CASE-L14 | investigation LRO | 929 | 4, Investigation Portal (1) | LRO (929) | 14 | 1 |
| CASE-119-1 | investigation MSL | 187 | 4 | 214 (frozen), MSL (187) | 32 | 1 |
| CASE-119-2 | + Mars 2020 | 384 | 4 | 214 (frozen), Mars 2020 (197), MSL (187) | 45 | 1 |
| CASE-119-3 | + instrument SHERLOC | 18 | 4 | 214 (frozen), Mars 2020 (18), MSL (0) | 45 (frozen), SHERLOC (18) | 1 |
| CASE-119-4 | + instrument ChemCam LIBS | 44 | 4 | 214 (frozen), MSL (26), Mars 2020 (18) | 45 (frozen), ChemCam LIBS (26), SHERLOC (18) | 1 |

#119 quotes MSL (167) and Mars 2020 (197); data has been added since. A few
other investigations also show small counts in its scenarios (Mars Pathfinder
and Phoenix at 1, from records that refer to several missions).

---

## Solr data assumptions

The code relies on these facts about the PDS Search API. The offline tests
can't check them. Re-check them by hand when results look wrong. Measured
2026-12-03.

- **S-1:** the `qt=keyword` handler returns only facet values with at least one hit. An explicit `facet.mincount=0` returns every value in the index (about 2,800 targets), so it isn't an option. It doesn't support `facet.query` or `json.facet`. It does support `key` and several tags in one `ex` (`{!ex=inv,ins key=…}`).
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

- **S-6:** a portal's `lid` is the same LID that the `*_ref` fields use, and its `data_class` is `Target`, `Instrument` or `Investigation`. No portal refers to itself (S-5: no target portal has `target_ref`, and so on), so LIST-7 never counts a record twice. Portals aren't all NASA (ESA, JAXA, KARI, ISRO), so the LID prefix can't be used to find them.

---

## Compared with the Drupal home search (home-search.md)

The home search hands off to this page with the same `page_types` /
`investigations` / `instruments` / `targets` parameters (CASE-H1), but its
dropdowns follow different rules:

| Behaviour | Home search | This page |
|---|---|---|
| Narrowing across groups | only by the group processed just before | open groups by every selection (REQ-9); frozen groups by earlier selections (REQ-10) |
| Depends on URL order | yes | only which values a frozen list shows (URL-4) |
| Keyword narrows facets | no (`q` is empty) | yes (REQ-2) |
| Selected facet keeps its values | first selected group only | every selected group (LIST-9) |
| Option order | display name (natural, case-insensitive) | count, then name (LIST-1) |
| Counts shown | no | yes |
| Selected value with no matches | — | kept at 0 (LIST-5) |
| Portals counted under their value | no | yes (LIST-7) |
| Facet requests per load | 1 + one per selected group | 4 |

## Compared with the old portal-wp app

The previous app (portal-wp `pages/search`) also froze selected groups in URL
order, with one facet request per selected group. Differences:

- Its frozen-list requests dropped the keyword (empty `q`). Here every request keeps it (REQ-2).
- It sorted values by name. Here they are sorted by count (LIST-1).
- It had the same portal gap (Target Portal → empty Targets). LIST-7 closes it.

---

## Open questions

Not yet decided. Each is pinned as it behaves today.

- **Q-2, more than 21 selections in one group (URL-3).** Raise the `qs` `arrayLimit`, or cap selections?
- **Q-3, page type labels (LIST-4).** The checklist capitalizes page types for display (`Target Portal`). Should the data carry the label instead?
- **Q-4, quoting.** Selected values are put inside `"…"` unescaped. A value containing `"` would break its `fq`. No current LID or page type contains one.

Closed: **Q-1** (portals in facets), by REQ-11 and LIST-7. **Q-5** (radio buttons for page type), since page type is multi-select again.
