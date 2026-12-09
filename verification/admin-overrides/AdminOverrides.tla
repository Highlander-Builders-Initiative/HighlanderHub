---------------------------- MODULE AdminOverrides ----------------------------
(***************************************************************************)
(* Can a pipeline run undo an admin's decision while the two overlap?      *)
(*                                                                         *)
(* Two imported listings, E and F, start published. One pipeline run       *)
(* (pipeline/run.py: publication, then the reconcile stage) runs while an  *)
(* admin edits, deletes, or marks the pair as different events.            *)
(*                                                                         *)
(* Each step below is one SQL statement, or one admin RPC that holds the   *)
(* source_assessments_publication advisory lock throughout. Postgres runs  *)
(* at READ COMMITTED,                                                      *)
(* so a statement sees what was committed when it ran, and an UPDATE,      *)
(* DELETE or ON CONFLICT DO UPDATE re-reads the latest version of a row it *)
(* had to wait for. Pipeline runs never overlap each other                 *)
(* (.github/workflows/scrape.yml, concurrency group                        *)
(* instagram-event-pipeline), so the model runs one.                       *)
(*                                                                         *)
(* same_event() (pipeline/reconcile_events.py) is not modeled: the model   *)
(* lets it answer either way for E and F, so the result holds for any      *)
(* matching rules. The same goes for the duplicate scorer and judge        *)
(* (machine_verdicts), which add pairs to merge; a pair the judge reads as *)
(* different is kept apart in that run and recorded after the remap.       *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences, TLC

CONSTANT MaxAdminActions

Ids == {"E", "F"}
Other(i) == CHOOSE j \in Ids : j # i

\* One events row. ver stands for updated_at: the set_updated_at trigger
\* (supabase/migrations/20260513073310_init_schema.sql) moves it on every
\* UPDATE. val says who wrote the listing's details last.
Row(v, l, n) == [exists |-> TRUE, locked |-> l, val |-> v, ver |-> n]
Absent == [exists |-> FALSE, locked |-> FALSE, val |-> "none", ver |-> 0]
NoWrite == "none"
\* A row publication has not written this transaction.
Untouched == [exists |-> FALSE, locked |-> FALSE, val |-> "untouched", ver |-> 0]

VARIABLES
    rows,          \* committed public.events
    tomb,          \* committed public.deleted_events
    different,     \* committed event_duplicate_reviews row for {E,F} with status 'different'

    \* reconcile_source_assessments(updates), one transaction
    \* (supabase/migrations/20261125000000_follow_up_posts.sql)
    pubPc, proposed, supported, todo, pending, pubLocks,

    \* reconcile_events.main()
    recPc, readRows, readDifferent, readTomb, update, removals, remapping, judged,

    \* the admin's server actions (src/app/admin/actions.ts)
    adminActions,

    \* history, for the properties
    adminDeleted, adminEdited, mergedDespiteDifferent

vars == <<rows, tomb, different, pubPc, proposed, supported, todo, pending, pubLocks,
          recPc, readRows, readDifferent, readTomb, update, removals, remapping, judged,
          adminActions, adminDeleted, adminEdited, mergedDespiteDifferent>>
pubVars == <<pubPc, proposed, supported, todo, pending, pubLocks>>
recVars == <<recPc, readRows, readDifferent, readTomb, update, removals, remapping, judged>>
adminVars == <<adminActions>>
history == <<adminDeleted, adminEdited, mergedDespiteDifferent>>

\* What publication's own statements see: its uncommitted writes, else the
\* committed row.
PubView(i) == IF pending[i] = Untouched THEN rows[i] ELSE pending[i]

\* Publication takes the advisory lock before its first statement and holds
\* it until it commits; remap holds it from its checks to its commit.
PubHoldsAdvisoryLock == pubPc \in {"upsert", "retire", "commit"}
AdvisoryLockHeld == PubHoldsAdvisoryLock \/ recPc = "remapDelete"

Init ==
    /\ rows = [i \in Ids |-> Row("import", FALSE, 0)]
    /\ tomb = {}
    /\ different = FALSE
    \* The sources being published this run propose some of the listings.
    /\ proposed \in SUBSET Ids
    /\ pubPc = "filter"
    /\ supported = {}
    /\ todo = {}
    /\ pending = [i \in Ids |-> Untouched]
    /\ pubLocks = {}
    /\ recPc = "wait"
    /\ readRows = [i \in Ids |-> Absent]
    /\ readDifferent = FALSE
    /\ readTomb = {}
    /\ update = NoWrite
    /\ removals = <<>>
    /\ remapping = {}
    /\ judged = FALSE
    /\ adminActions = 0
    /\ adminDeleted = {}
    /\ adminEdited = {}
    /\ mergedDespiteDifferent = FALSE

-----------------------------------------------------------------------------
(* Publication: reconcile_source_assessments                                *)

\* `select ... into supported`: drop proposed rows that are tombstoned or
\* locked. (The alias rule for rekeyed identities is not modeled.)
PubFilter ==
    /\ pubPc = "filter"
    /\ supported' = {c \in proposed : c \notin tomb /\ ~rows[c].locked}
    /\ todo' = supported'
    /\ pubPc' = IF supported' = {} THEN "retire" ELSE "upsert"
    /\ UNCHANGED <<rows, tomb, different, proposed, pending, pubLocks>>
    /\ UNCHANGED <<recVars, adminVars, history>>

\* `insert into events ... on conflict(id) do update ... where <details
\* changed> and not events.is_locked and not exists(deleted_events)`.
\* On a conflict the row is locked whether or not the WHERE passes, and the
\* WHERE reads the latest committed row. With no conflict it is a plain
\* insert, which checks nothing.
PubUpsert(c) ==
    /\ pubPc = "upsert"
    /\ c \in todo
    /\ IF PubView(c).exists
       THEN /\ pubLocks' = pubLocks \cup {c}
            \* `do update set` does not list is_locked: the row keeps its lock.
            /\ \E changed \in BOOLEAN :
                 pending' = IF changed /\ ~rows[c].locked /\ c \notin tomb
                            THEN [pending EXCEPT ![c] = Row("import", rows[c].locked, PubView(c).ver + 1)]
                            ELSE pending
       ELSE /\ pubLocks' = pubLocks \cup {c}
            /\ pending' = [pending EXCEPT ![c] = Row("import", FALSE, 0)]
    /\ todo' = todo \ {c}
    /\ pubPc' = IF todo' = {} THEN "retire" ELSE "upsert"
    /\ UNCHANGED <<rows, tomb, different, proposed, supported>>
    /\ UNCHANGED <<recVars, adminVars, history>>

\* `delete from events e where e.id = any(retire) and not e.is_locked ...
\* and not exists(<a source still supports it>)`: the source's own ids that
\* the filter dropped. (Other sources supporting the row are not modeled.)
PubRetire ==
    /\ pubPc = "retire"
    /\ LET gone == {c \in proposed \ supported : PubView(c).exists /\ ~rows[c].locked}
       IN /\ pending' = [i \in Ids |-> IF i \in gone THEN Absent ELSE pending[i]]
          /\ pubLocks' = pubLocks \cup gone
    /\ pubPc' = "commit"
    /\ UNCHANGED <<rows, tomb, different, proposed, supported, todo>>
    /\ UNCHANGED <<recVars, adminVars, history>>

PubCommit ==
    /\ pubPc = "commit"
    /\ rows' = [i \in Ids |-> IF pending[i] = Untouched THEN rows[i] ELSE pending[i]]
    /\ pending' = [i \in Ids |-> Untouched]
    /\ pubLocks' = {}
    /\ pubPc' = "done"
    /\ recPc' = "readRows"
    /\ UNCHANGED <<tomb, different, proposed, supported, todo>>
    /\ UNCHANGED <<readRows, readDifferent, readTomb, update, removals, remapping, judged>>
    /\ UNCHANGED <<adminVars, history>>

-----------------------------------------------------------------------------
(* Reconcile stage: reconcile_events.main()                                 *)

\* `rows = _reconciliation_rows()`
RecReadRows ==
    /\ recPc = "readRows"
    /\ readRows' = rows
    /\ recPc' = "readReviews"
    /\ UNCHANGED <<rows, tomb, different, readDifferent, readTomb, update, removals, remapping, judged>>
    /\ UNCHANGED <<pubVars, adminVars, history>>

\* `reviews, queue = load_reviews()`
RecReadReviews ==
    /\ recPc = "readReviews"
    /\ readDifferent' = different
    /\ recPc' = "readTomb"
    /\ UNCHANGED <<rows, tomb, different, readRows, readTomb, update, removals, remapping, judged>>
    /\ UNCHANGED <<pubVars, adminVars, history>>

\* `get_deleted_event_ids()`, the argument to plan()
RecReadTomb ==
    /\ recPc = "readTomb"
    /\ readTomb' = tomb
    /\ recPc' = "plan"
    /\ UNCHANGED <<rows, tomb, different, readRows, readDifferent, update, removals, remapping, judged>>
    /\ UNCHANGED <<pubVars, adminVars, history>>

Removal(i, replacement) == [id |-> i, replacement |-> replacement, ver |-> readRows[i].ver]
Suppress(S) == IF S = {} THEN <<>>
               ELSE IF Cardinality(S) = 1 THEN <<Removal(CHOOSE i \in S : TRUE, NoWrite)>>
               ELSE <<Removal("E", NoWrite), Removal("F", NoWrite)>>

\* machine_verdicts() then plan(): the judge may read E and F as different
\* (only while both are live and no review keeps them apart); reconcile adds
\* that to the reviews plan() reads. plan(): a group holding a tombstone
\* drops its live unlocked rows (the tombstoned row itself, and a live row
\* same_event() groups with it); a group of two picks a winner (a locked row
\* wins) and removes the unlocked loser, unless the reviews it read, the
\* judge's included, judged the pair different. Whether E and F are the
\* same event is left open.
RecPlan ==
    /\ recPc = "plan"
    /\ \E judge \in BOOLEAN :
       judged' = (judge /\ ~readDifferent /\ \A i \in Ids : readRows[i].exists)
    /\ LET live == {i \in Ids : readRows[i].exists}
           unlocked == {i \in live : ~readRows[i].locked}
           tombstoned == unlocked \cap readTomb
           grouped == IF readTomb = {} THEN {} ELSE unlocked
           canMerge == live = Ids /\ readTomb = {} /\ ~readDifferent /\ ~judged'
       IN \/ /\ update' = NoWrite
             /\ \E suppressed \in SUBSET grouped :
                  removals' = Suppress(tombstoned \cup suppressed)
          \/ /\ canMerge
             /\ \E w \in Ids :
                  LET l == Other(w) IN
                  /\ readRows[w].locked \/ ~readRows[l].locked
                  /\ ~readRows[l].locked
                  /\ removals' = <<Removal(l, w)>>
                  \* merge_duplicates() may or may not change the winner.
                  /\ \E rewrite \in BOOLEAN :
                       update' = IF rewrite /\ ~readRows[w].locked THEN w ELSE NoWrite
    /\ recPc' = "update"
    /\ UNCHANGED <<rows, tomb, different, readRows, readDifferent, readTomb, remapping>>
    /\ UNCHANGED <<pubVars, adminVars, history>>

\* `update(changes).eq('id', ...).eq('is_locked', False).eq('updated_at', ...)`;
\* any other row count raises, which ends the stage.
RecUpdate ==
    /\ recPc = "update"
    /\ IF update = NoWrite
       THEN /\ recPc' = "remap" /\ UNCHANGED rows
       ELSE IF rows[update].exists /\ ~rows[update].locked /\ rows[update].ver = readRows[update].ver
            THEN /\ rows' = [rows EXCEPT ![update] = Row("import", FALSE, rows[update].ver + 1)]
                 /\ recPc' = "remap"
            ELSE /\ recPc' = "failed" /\ UNCHANGED rows
    /\ UNCHANGED <<tomb, different, readRows, readDifferent, readTomb, update, removals, remapping, judged>>
    /\ UNCHANGED <<pubVars, adminVars, history>>

\* remap_assessed_event_sources(removals), one transaction under the
\* publication advisory lock
\* (supabase/migrations/20261204000000_admin_decisions_under_publication_lock.sql):
\* skip a missing or locked row; raise if updated_at moved, or if the latest
\* reviews judge the row and its replacement different; else delete it.
RemapStale(r) == rows[r.id].exists /\ ~rows[r.id].locked /\ rows[r.id].ver # r.ver
RemapDeletes == {k \in 1..Len(removals) :
                    rows[removals[k].id].exists /\ ~rows[removals[k].id].locked}
RemapJudgedDifferent == different /\ \E k \in RemapDeletes : removals[k].replacement # NoWrite
\* The checks: `select ... for update` on each row, then the raises. A raise
\* rolls the whole call back. Rows that pass stay locked until the delete.
RecRemapCheck ==
    /\ recPc = "remap"
    /\ ~AdvisoryLockHeld
    /\ recPc' = IF (\E k \in 1..Len(removals) : RemapStale(removals[k])) \/ RemapJudgedDifferent
                THEN "failed" ELSE "remapDelete"
    /\ remapping' = {removals[k] : k \in RemapDeletes}
    /\ UNCHANGED <<rows, tomb, different, readRows, readDifferent, readTomb, update, removals, judged>>
    /\ UNCHANGED <<pubVars, adminVars, history>>

\* The deletes, later statements of the same transaction, then commit.
\* `delete from events where id = existing.id` deletes the rows the checks
\* locked, without looking at them again.
RecRemapDelete ==
    /\ recPc = "remapDelete"
    /\ rows' = [i \in Ids |-> IF \E r \in remapping : r.id = i THEN Absent ELSE rows[i]]
    /\ mergedDespiteDifferent' = (mergedDespiteDifferent \/
           ((different \/ judged) /\ \E r \in remapping : r.replacement # NoWrite))
    /\ recPc' = "record"
    /\ UNCHANGED <<tomb, different, readRows, readDifferent, readTomb, update, removals, remapping, judged>>
    /\ UNCHANGED <<pubVars, adminVars, adminDeleted, adminEdited>>

\* record_duplicate_decisions(): the judge's "different" becomes the pair's
\* review row. `update ... where status = 'pending'`, else an insert that
\* ignores a row already there: an admin's decision is never overwritten.
\* (A recorded duplicate names a pair one of whose rows the remap deleted;
\* the model has no admin merge for it to race.)
\* The run then rewrites the pending queue (queue_duplicate_reviews: empty
\* while the judge is on). It only inserts pending rows that ignore an
\* existing row and deletes rows `where status = 'pending'`, so it never
\* touches a decision; the model leaves it out.
RecRecord ==
    /\ recPc = "record"
    /\ different' = (different \/ judged)
    /\ recPc' = "done"
    /\ UNCHANGED <<rows, tomb, readRows, readDifferent, readTomb, update, removals, remapping, judged>>
    /\ UNCHANGED <<pubVars, adminVars, history>>

-----------------------------------------------------------------------------
(* Admin: src/app/admin/actions.ts                                          *)

AdminCanAct == adminActions < MaxAdminActions

\* Rows remap has locked with `select ... for update` and will delete.
RemapRowLocks == IF recPc = "remapDelete" THEN {r.id : r \in remapping} ELSE {}

\* updateEvent(): one UPDATE that writes the details and is_locked = true.
\* It waits for any row lock publication or remap holds on the row.
AdminEdit(i) ==
    /\ AdminCanAct
    /\ rows[i].exists
    /\ i \notin pubLocks \cup RemapRowLocks
    /\ rows' = [rows EXCEPT ![i] = Row("admin", TRUE, rows[i].ver + 1)]
    /\ adminEdited' = adminEdited \cup {i}
    /\ adminActions' = adminActions + 1
    /\ UNCHANGED <<tomb, different, adminDeleted, mergedDespiteDifferent>>
    /\ UNCHANGED <<pubVars, recVars>>

\* deleteEvent() calls delete_event(): under the publication advisory lock,
\* upsert into deleted_events and delete from events, in one transaction.
AdminDelete(i) ==
    /\ AdminCanAct
    /\ rows[i].exists
    /\ ~AdvisoryLockHeld
    /\ tomb' = tomb \cup {i}
    /\ rows' = [rows EXCEPT ![i] = Absent]
    /\ adminDeleted' = adminDeleted \cup {i}
    /\ adminActions' = adminActions + 1
    /\ UNCHANGED <<different, adminEdited, mergedDespiteDifferent>>
    /\ UNCHANGED <<pubVars, recVars>>

\* markEventsDifferent() calls mark_events_different(): under the
\* publication advisory lock, read both listings and upsert the decision.
AdminMarkDifferent ==
    /\ AdminCanAct
    /\ \A i \in Ids : rows[i].exists
    /\ ~AdvisoryLockHeld
    /\ ~different
    /\ different' = TRUE
    /\ adminActions' = adminActions + 1
    /\ UNCHANGED <<rows, tomb, history>>
    /\ UNCHANGED <<pubVars, recVars>>

-----------------------------------------------------------------------------

\* The run has ended. Only here may the model stop, so TLC reports any other state with no next step
\* as a deadlock: a stall the code cannot have.
Finished ==
    /\ recPc \in {"done", "failed"}
    /\ UNCHANGED vars

Next ==
    \/ PubFilter \/ (\E c \in Ids : PubUpsert(c)) \/ PubRetire \/ PubCommit
    \/ RecReadRows \/ RecReadReviews \/ RecReadTomb \/ RecPlan \/ RecUpdate \/ RecRemapCheck \/ RecRemapDelete \/ RecRecord
    \/ (\E i \in Ids : AdminEdit(i) \/ AdminDelete(i)) \/ AdminMarkDifferent
    \/ Finished

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Properties                                                               *)

TypeOK ==
    /\ tomb \subseteq Ids
    /\ adminDeleted \subseteq tomb
    /\ pubLocks \subseteq Ids
    /\ different \in BOOLEAN

\* A listing the admin deleted never shows again.
DeletedStaysDeleted == \A i \in adminDeleted : ~rows[i].exists

\* A listing the admin edited keeps the admin's details, unless the admin
\* deleted it.
AdminEditKept == \A i \in adminEdited \ adminDeleted :
                    rows[i].exists /\ rows[i].locked /\ rows[i].val = "admin"

\* A pair the admin, or the run's own judge, judged different is never merged.
DifferentNeverMerged == ~mergedDespiteDifferent
=============================================================================
