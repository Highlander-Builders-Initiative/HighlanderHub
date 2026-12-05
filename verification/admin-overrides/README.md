# Admin-override model

`AdminOverrides.tla` checks that a pipeline run cannot undo an admin's edit,
delete, or "different events" decision while the two overlap. TLC tries every
interleaving of one pipeline run (publication, then reconcile) with up to two
admin actions on two listings. CI runs `check.sh`, and
`tests/admin-overrides-coverage.test.mjs` fails when the code the model mirrors
(`fingerprint.mjs` lists it) changes.

## When the coverage test fails

1. Edit the matching action in the model so it mirrors the new code: one step
   per SQL statement, or per RPC holding a row lock or the advisory lock. Check
   every field the action writes against the code's SET list.
2. Run `check.sh`.
3. Show the result depends on your change, on a scratch copy of the model with
   a fresh `-metadir`: delete a guard you added (the property should fail), or
   restore one you removed (it should pass).
4. If every property holds, run `node fingerprint.mjs --write`.

## Reading a result

- `NEW VIOLATION`: turn the trace in `out/<property>.txt` into real
  statements in order ("publication's filter ran, then the admin's tombstone
  upsert, then ..."). If every step is a statement the code runs, in an order
  READ COMMITTED allows, it is a real race: report it, and don't weaken the
  property, add a guard the code lacks, or record new hashes. If some step is
  impossible (two statements interleave that share a transaction or lock),
  fix the model and cite the code line in the step's comment.
- `known finding no longer reproduces`: confirm the fix, then delete that line
  from `known-findings.txt`. That file lists only bugs already in the code.
- `STALL`: an action is missing a case. Fix the model.

## Not covered

Merge policy (`same_event()` is abstracted), the admin's own merge,
retention's `retire_old_events`, `refresh_missing_flyers`, Discord
notifications, and details reconcile's winner may copy from a listing before a
"different" decision aborts the remap.
