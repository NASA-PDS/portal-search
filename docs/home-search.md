# How the Home Search Works

This document explains how the PDS Home Search form (`src/Form/PdsHomeForm.php`)
builds its dropdowns, how selecting an option narrows the other dropdowns, and
what happens when the user searches.

All data comes from the PDS Search API (`pds_services.pds_search_service`,
default base URL `https://pds.nasa.gov/services/search/search`). Nothing is
stored in Drupal; the form is rebuilt from the URL on every page load.

---

## Overview

```
 URL ?filters=...&keyword=...
          │
          ▼
 PdsHomeForm::buildForm()
   1. parse "filters" from the URL
   2. ask Solr which values exist (facet counts)
   3. look up display names (reference data)
   4. build one <select multiple> per group, options sorted by name
          │
          ▼
 home_page_dropdown.js
   turns each <select> into a pill dropdown with checkboxes
          │
   user ticks / unticks a checkbox
          ▼
 hidden "SearchHidden" button submits ──► submitFormFromCheck()
   rebuilds "filters" from all ticked values and redirects
   back to the same page ──► buildForm() runs again with the new URL

 user clicks "Search" ──► submitForm()
   redirects to the Search Catalog app (pds_search_catalog.app)
```

The narrowing is done by **reloading the page**. Each tick or untick adds or
removes a value in the `filters` URL parameter, and the server rebuilds every
dropdown for the new URL.

---

## The filter groups

The groups are defined in `$filterMap` in `buildForm()`:

| URL key | Solr field          | Dropdown title             | Name source                   | Order |
|---------|---------------------|----------------------------|-------------------------------|-------|
| `tar`   | `target_ref`        | Planetary Bodies & Systems | reference data `Target`       | 0     |
| `inv`   | `investigation_ref` | Investigations             | reference data `Investigation`| 1     |
| `ins`   | `instrument_ref`    | Instruments                | reference data `Instrument`   | 2     |
| `ptype` | `page_type`         | Page Type                  | the facet value itself        | 3     |

`ptype` is a "single" group (`'single' => true`). Its values are plain strings
(`data`, `target portal`, …) rather than LIDs, so they have no reference
titles. The value is used as the label and capitalized for display
(`ucwords`). The submitted value stays lowercase.

---

## The `filters` URL parameter

Selections are kept in one parameter as `group+value` pairs joined by `+`:

```
filters=tar+urn:nasa:pds:context:target:satellite.earth.moon
filters=tar+urn:...:satellite.earth.moon+inv+urn:...:investigation:mission.lro
```

URL-encoded, `+` becomes `%2B` and `:` becomes `%3A`, for example:

```
/node/3142?filters=tar%2Burn%3Anasa%3Apds%3Acontext%3Atarget%3Asatellite.earth.moon
```

`parseFilters()` turns this into an array keyed by group, in URL order:

```php
['tar' => ['urn:nasa:pds:context:target:satellite.earth.moon']]
```

The form declares the cache contexts `url.query_args:filters` and
`url.query_args:keyword`, so Drupal caches a separate copy of the form for each
filter combination.

---

## Step by step: building the dropdowns

### 1. Unfiltered facet counts

`getFilterCounts()` asks Solr for every value of the four fields, with no
rows and no limit:

```
?wt=json&qt=keyword&q=&rows=0&facet=on
 &facet.field=page_type&facet.field=investigation_ref
 &facet.field=instrument_ref&facet.field=target_ref
 &facet.limit=-1
```

Solr returns each field as a flat list of `[value, count, value, count, …]`.
The form reads only the values (even indexes); the counts are not shown. The
service returns only values with a count above zero.

### 2. Display names

For `tar`, `inv` and `ins`, `getReferenceData()` fetches every context product
of that class (`q=data_class:Target&fl=title,identifier&rows=10000`). This
gives a list of `{identifier, title}` used to turn a LID into a readable name.

A facet value with **no matching reference entry is dropped**. For example,
`target_ref` also contains some `instrument_host` LIDs. They have no `Target`
title, so they never appear in the Planetary Bodies dropdown.

### 3. Selected groups (groups that appear in the URL)

The form walks through the groups in `filters`, **in URL order**. For each one
it:

1. builds the dropdown from the **current** facet list, with the URL values
   pre-checked;
2. builds an `fq` (filter query) for **that group's** selected values;
3. re-queries the facet counts with that `fq`. The result is used by the next
   dropdown built after it.

The `fq` for a group ORs every selected value, and each value also matches the
context product itself through `identifier`:

```
&fq=target_ref:"urn:...:satellite.earth.moon" OR identifier:"urn:...:satellite.earth.moon"
```

### 4. Unselected groups

Every group that is not in the URL is built from the **last** facet query from
step 3. That is the step that removes values unrelated to the selection.

### 5. Sorting and rendering

- `buildSelectItem()` turns each group into `#options` (`identifier => name`).
  It then sorts the options by display name (`uasort` + `strnatcasecmp`:
  case-insensitive, with numbers in natural order, so "2 Pallas" comes before
  "10 Hygiea"). Keys are kept, so the submitted values don't change.
- The four dropdowns are placed in `order` (Targets, Investigations,
  Instruments, Page Type), whatever order they appear in the URL.

---

## Example: selecting Moon

Starting URL:

```
/node/3142?filters=tar%2Burn%3Anasa%3Apds%3Acontext%3Atarget%3Asatellite.earth.moon
```

1. `parseFilters()` → `['tar' => ['urn:nasa:pds:context:target:satellite.earth.moon']]`
2. Unfiltered facet query → all values for every field.
3. **Planetary Bodies & Systems** (`tar`, selected) is built from the
   **unfiltered** list. Every target is still listed and Moon is checked, so
   the user can add more targets.
4. A new facet query runs with
   `fq=target_ref:"…moon" OR identifier:"…moon"`.
5. **Investigations**, **Instruments** and **Page Type** are not in the URL.
   They are built from that Moon-filtered query, so they show only values that
   appear on documents referencing the Moon.
6. A **Moon** chip with an `X` appears above the dropdowns.

Counts from the live API (November 2026) show how much the list shrinks:

| Field               | All values | With Moon selected |
|---------------------|-----------:|-------------------:|
| Matching documents  | 17,064     | 1,582              |
| `investigation_ref` | 206        | 48                 |
| `instrument_ref`    | 1,184      | 250                |
| `page_type`         | 9          | 5                  |

With Moon selected, Page Type shows only *Data, Instrument Host Portal,
Investigation Portal, Resource* and *Target Portal*.

---

## User actions

### Ticking or unticking a checkbox

`js/home_page_dropdown.js` hides each `<select multiple>` and draws a pill
button ("All" or "N Selected") with a checkbox list. When a checkbox changes,
it:

1. copies the checked values back into the hidden `<select>`;
2. clicks the hidden `SearchHidden` button (`.pds_home_search_submit_from_check`).

`submitFormFromCheck()` rebuilds `filters` from **all** groups' selected values
and redirects to the current page (`<current>`), keeping `keyword`. The page
then rebuilds as described above.

### Removing a chip (`X`)

Each chip is a submit button carrying its `group`, `identifier` and the current
`filters`. `submitChipRemove()` removes that `group+identifier` pair from the
string (`formatFiltersForUrl()`) and redirects to the current page.

### Clicking Search

`submitForm()` does **not** reload the home page. It redirects to the Search
Catalog app (`pds_search_catalog.app`) and converts the selections to that
app's query format:

| Group   | Catalog query parameter      |
|---------|------------------------------|
| `tar`   | `targets[n][topic]=<LID>`        |
| `inv`   | `investigations[n][topic]=<LID>` |
| `ins`   | `instruments[n][topic]=<LID>`    |
| `ptype` | `page_types[n][topic]=<value>`   |

along with `keyword` if one was entered.

---

## Behaviours to be aware of

These describe how the code currently works. They are not necessarily
intended behaviour.

- **Narrowing is not cumulative across selected groups.** Each re-query uses
  only the `fq` of the group just processed, not all selected groups. Take
  `filters=tar+<moon>+inv+<lro>`:
  - Targets: all targets (unfiltered).
  - Investigations: filtered by Moon.
  - Instruments and Page Type: filtered by **LRO only**, not by Moon *and* LRO.

  The `$fqString` built from all groups at the top of `buildForm()` is never
  used for the facet queries.
- **The keyword does not narrow the dropdowns.** Facet queries always send an
  empty `q`. The keyword is only carried along in the URL and passed to the
  Search Catalog.
- **URL order matters.** The first selected group is always built from
  unfiltered counts. Each later selected group is narrowed by the group before
  it.
- **Selected Page Type shows only one option.** When `ptype` is in the URL, its
  dropdown contains only the first selected value (`$parsedFilter[0]`), so a
  second page type can't be added until the first is removed.
- **Several API calls per page load.** One unfiltered facet query, three
  reference-data queries, and one more facet query per selected group. If any
  call fails, the form shows "Error loading filter options".
