# Operation coverage

`operations.tsv` lists every Dokploy API operation, one per row, with a
`status` column that records how far this provider covers it. `procedure` is
`<router>.<name>`, and `category` says what kind of operation it is.

## Statuses

- `missing`: no code uses the operation yet.
- `implemented`: code uses it, but no live test covers it.
- `tested`: a live test against a Dokploy instance covers it.
- `deferred`: it needs a Dokploy license and is not built yet.

Update a row's `status` in the same change that adds the code or the test.

## Report

```sh
node coverage/report.ts          # counts per router and per category
node coverage/report.ts --check  # validate only, prints nothing on success
```

The script exits 1 and names the line when the header, a column count, a
status or a category is wrong, when a procedure appears twice, or when the
file does not have 661 rows.
