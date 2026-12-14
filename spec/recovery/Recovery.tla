---------------------------- MODULE Recovery ----------------------------
(* Checkpoint recovery protocol for fh-coop (room.js, native/src/room.rs, client/recover.js):
   - Periodic checkpoints are staged and validated atomically on the host (`disk`).
   - Reading a checkpoint (`park!`) does NOT delete it: dropped replies, failed extraction,
     or interrupted loading let the player retry until safely live and replaced (`ParkSafe`).
   - A live player (`phase = "live"`) cannot replay a checkpoint (`resumeFor`).
   - A checkpoint from another run cannot be offered or loaded (`worldbusy`) when a different
     run is currently founded on the host.
   - Deliberate Quit to Title (`QuitTitle`) or starting fresh (`StartRun`) clears the checkpoint. *)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Runs,     \* e.g. {R1, R2}
          MaxGen    \* maximum checkpoint generation (small bound, e.g. 2)

VARIABLES curRun,     \* "none" | Runs (active founded run on the host)
          phase,      \* "title" | "loading" | "live"
          conn,       \* BOOLEAN: client WebSocket connected
          playerRun,  \* "none" | Runs (runId loaded/running on client)
          playerGen,  \* 0..MaxGen (state generation on client)
          disk,       \* [has, run, gen] on host disk (parked/<name>.json)
          reply,      \* [pending, has, run, gen] in-flight parkdata message
          asked,      \* BOOLEAN: client awaiting park! reply (Coop.resuming)
          needRepark, \* BOOLEAN: resumed, awaiting first safe replacement
          seen        \* ghost set for reachability witnesses

vars == <<curRun, phase, conn, playerRun, playerGen, disk, reply, asked, needRepark, seen>>

NoDisk == [has |-> FALSE, run |-> "none", gen |-> 0]
NoReply == [pending |-> FALSE, has |-> FALSE, run |-> "none", gen |-> 0]
RunOpt == Runs \cup {"none"}

TypeOK ==
    /\ curRun \in RunOpt
    /\ phase \in {"title", "loading", "live"}
    /\ conn \in BOOLEAN
    /\ playerRun \in RunOpt
    /\ playerGen \in 0..MaxGen
    /\ disk \in [has : BOOLEAN, run : RunOpt, gen : 0..MaxGen]
    /\ reply \in [pending : BOOLEAN, has : BOOLEAN, run : RunOpt, gen : 0..MaxGen]
    /\ asked \in BOOLEAN
    /\ needRepark \in BOOLEAN
    /\ seen \subseteq {"dropped", "extract_fail", "abort_load", "retry_ok", "safe_replace", "cross_run_blocked", "quit_cleared"}

Init ==
    /\ curRun = "none"
    /\ phase = "title"
    /\ conn = TRUE
    /\ playerRun = "none"
    /\ playerGen = 0
    /\ disk = NoDisk
    /\ reply = NoReply
    /\ asked = FALSE
    /\ needRepark = FALSE
    /\ seen = {}

\* Player starts or joins fresh (`how = "new"`); clears any prior checkpoint.
StartRun(r) ==
    /\ r \in Runs
    /\ conn /\ phase = "title" /\ ~asked /\ ~reply.pending
    /\ curRun = "none" \/ curRun = r
    /\ curRun' = r
    /\ phase' = "live"
    /\ playerRun' = r
    /\ playerGen' = 1
    /\ disk' = NoDisk
    /\ needRepark' = FALSE
    /\ UNCHANGED <<conn, reply, asked, seen>>

\* Safe periodic park on map (`Coop.parkNow()` -> `writeCheckpoint`).
\* First safe park after Resume retires and replaces the handoff copy.
ParkSafe ==
    /\ conn /\ phase = "live" /\ curRun # "none" /\ playerRun = curRun
    /\ needRepark \/ playerGen < MaxGen
    /\ LET g == IF needRepark THEN playerGen ELSE playerGen + 1
       IN /\ playerGen' = g
          /\ disk' = [has |-> TRUE, run |-> curRun, gen |-> g]
    /\ needRepark' = FALSE
    /\ seen' = IF needRepark THEN seen \cup {"safe_replace"} ELSE seen
    /\ UNCHANGED <<curRun, phase, conn, playerRun, reply, asked>>

\* Abrupt drop / browser close (`room.js drop`). Preserves `disk`.
Crash ==
    /\ conn
    /\ conn' = FALSE
    /\ phase' = "title"
    /\ playerRun' = "none"
    /\ playerGen' = 0
    /\ reply' = NoReply
    /\ asked' = FALSE
    /\ needRepark' = FALSE
    /\ UNCHANGED <<curRun, disk, seen>>

\* Intentional Quit to Title (`wentToTitle` -> `leftworld`). Clears `disk`.
QuitTitle ==
    /\ conn /\ phase = "live"
    /\ phase' = "title"
    /\ playerRun' = "none"
    /\ playerGen' = 0
    /\ disk' = NoDisk
    /\ needRepark' = FALSE
    /\ seen' = seen \cup {"quit_cleared"}
    /\ UNCHANGED <<curRun, conn, reply, asked>>

Reconnect ==
    /\ ~conn
    /\ conn' = TRUE
    /\ UNCHANGED <<curRun, phase, playerRun, playerGen, disk, reply, asked, needRepark, seen>>

\* Another player ends or starts a different run on the host while this player is out.
HostSwitchRun(r) ==
    /\ phase # "live"
    /\ r \in RunOpt
    /\ r # curRun
    /\ curRun' = r
    /\ UNCHANGED <<phase, conn, playerRun, playerGen, disk, reply, asked, needRepark, seen>>

\* Client requests checkpoint (`park!`), server runs `resumeFor(peer)`.
RequestPark ==
    /\ conn
    /\ phase = "title"
    /\ ~asked /\ ~reply.pending
    /\ LET allowed == disk.has /\ (curRun = "none" \/ disk.run = curRun)
       IN /\ reply' = [pending |-> TRUE,
                       has |-> allowed,
                       run |-> IF allowed THEN disk.run ELSE "none",
                       gen |-> IF allowed THEN disk.gen ELSE 0]
          /\ seen' = IF disk.has /\ ~allowed THEN seen \cup {"cross_run_blocked"} ELSE seen
    /\ disk' = disk
    /\ asked' = TRUE
    /\ UNCHANGED <<curRun, phase, conn, playerRun, playerGen, needRepark>>

\* Reply lost before client processes `parkdata`.
DropReply ==
    /\ conn /\ reply.pending
    /\ reply' = NoReply
    /\ asked' = FALSE
    /\ seen' = IF reply.has THEN seen \cup {"dropped"} ELSE seen
    /\ UNCHANGED <<curRun, phase, conn, playerRun, playerGen, disk, needRepark>>

\* Client receives `parkdata` but `extractSaveContents` fails before Scene_Map.
FailExtract ==
    /\ conn /\ phase = "title" /\ reply.pending /\ reply.has /\ asked
    /\ reply' = NoReply
    /\ asked' = FALSE
    /\ phase' = "title"
    /\ playerRun' = "none"
    /\ playerGen' = 0
    /\ seen' = seen \cup {"extract_fail"}
    /\ UNCHANGED <<curRun, conn, disk, needRepark>>

\* Client extracts `parkdata` (or handles empty reply) and begins loading Scene_Map.
ApplyReply ==
    /\ conn /\ phase = "title" /\ reply.pending /\ asked
    /\ IF reply.has THEN
           /\ phase' = "loading"
           /\ playerRun' = reply.run
           /\ playerGen' = reply.gen
       ELSE
           /\ phase' = "title"
           /\ playerRun' = "none"
           /\ playerGen' = 0
    /\ reply' = NoReply
    /\ asked' = FALSE
    /\ UNCHANGED <<curRun, conn, disk, needRepark, seen>>

\* Loading interrupted before `world?` completes.
AbortLoad ==
    /\ conn /\ phase = "loading"
    /\ phase' = "title"
    /\ playerRun' = "none"
    /\ playerGen' = 0
    /\ seen' = seen \cup {"abort_load"}
    /\ UNCHANGED <<curRun, conn, disk, reply, asked, needRepark>>

\* `world?` (`how = "park"`) accepted into matching (or newly re-founded) run.
ArriveResume ==
    /\ conn /\ phase = "loading"
    /\ curRun = "none" \/ curRun = playerRun
    /\ curRun' = playerRun
    /\ phase' = "live"
    /\ needRepark' = TRUE
    /\ seen' = IF (seen \cap {"dropped", "extract_fail", "abort_load"}) # {} THEN seen \cup {"retry_ok"} ELSE seen
    /\ UNCHANGED <<conn, playerRun, playerGen, disk, reply, asked>>

\* `world?` (`how = "park"`) rejected (`worldbusy`) because another run was founded meanwhile.
RejectCrossRun ==
    /\ conn /\ phase = "loading"
    /\ curRun # "none" /\ curRun # playerRun
    /\ phase' = "title"
    /\ playerRun' = "none"
    /\ playerGen' = 0
    /\ seen' = seen \cup {"cross_run_blocked"}
    /\ UNCHANGED <<curRun, conn, disk, reply, asked, needRepark>>

Next ==
    \/ \E r \in Runs : StartRun(r)
    \/ ParkSafe
    \/ Crash
    \/ QuitTitle
    \/ Reconnect
    \/ \E r \in RunOpt : HostSwitchRun(r)
    \/ RequestPark
    \/ DropReply
    \/ FailExtract
    \/ ApplyReply
    \/ AbortLoad
    \/ ArriveResume
    \/ RejectCrossRun

Spec == Init /\ [][Next]_vars

\* ---- Invariants ----
NoCrossRunLive == (phase = "live" /\ curRun # "none") => playerRun = curRun
NoLiveRedemption == (asked \/ reply.pending) => phase = "title"
CheckpointKeptUntilSafe ==
    ((asked /\ reply.pending /\ reply.has) \/ (phase = "loading" /\ (curRun = "none" \/ curRun = playerRun))) => disk.has

\* ---- Action properties ----
RequestNeverCrossRun ==
    [][(~reply.pending /\ reply'.pending /\ reply'.has /\ curRun # "none") => reply'.run = curRun]_vars

DurableAcrossDrop ==
    [][(phase = "title" /\ conn /\ reply.pending /\ reply.has /\ ~reply'.pending /\ phase' = "title")
        => (disk'.has /\ disk'.run = disk.run /\ disk'.gen = disk.gen)]_vars

DurableAcrossAbort ==
    [][(phase = "loading" /\ disk.has /\ phase' = "title" /\ ~(curRun # "none" /\ playerRun # curRun))
        => (disk'.has /\ disk'.run = disk.run /\ disk'.gen = disk.gen)]_vars

\* ---- Witnesses ----
Witness_RetryAfterDrop == "dropped" \in seen /\ "retry_ok" \in seen /\ phase = "live"
Witness_RetryAfterExtractFail == "extract_fail" \in seen /\ "retry_ok" \in seen /\ phase = "live"
Witness_RetryAfterLoadAbort == "abort_load" \in seen /\ "retry_ok" \in seen /\ phase = "live"
Witness_SafeReplace == "safe_replace" \in seen /\ ~needRepark /\ disk.has
Witness_CrossRunBlocked == "cross_run_blocked" \in seen
Witness_QuitClears == "quit_cleared" \in seen /\ ~disk.has /\ phase = "title"
=============================================================================
