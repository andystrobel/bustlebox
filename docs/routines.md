# Routines

A routine is a recurring task of an agent, like a cron job: a name, a task (the prompt the
agent gets on every run) and a schedule. It belongs to a **project**: it works in that
project's folder and reports there.

Create one in the agent's **Routines** tab, from a project's ⋯ menu ("Routine for this
project"), or just ask the agent in the chat ("Please set up a routine: every Monday at
8 …"). The agent then uses the hub tools `create_routine`, `update_routine`,
`set_routine_enabled`, `delete_routine`, `run_routine` and `list_routines`.

## Schedule

Once, daily, weekly, monthly or a free 5-field cron expression, always in Europe/Berlin
(daylight saving time included). The editor shows the next three runs. A routine can use
its own model and has a time limit (30 minutes by default).

## Reporting

- **Always:** every run is a message in the project, marked "Routine …".
- **Only on errors or questions.**
- **Never.**

The agent ends each run with a status line that the hub reads and removes. Quiet runs keep
their result in the routine's history; approvals always show up.

## Runs

The scheduler lives in the hub. Every run starts a fresh session of its own — with core
memory, the project summary and the last three results — next to the project's
conversation, and is stopped after its time limit. If the previous run is still going, the
new one is skipped.

**Missed runs are never made up on their own.** A routine that runs late may act on stale
assumptions (a daily report sent twice, a reminder after the fact). If the agent's computer
was off or the hub was not running, the agent asks in the project once its computer is back
("did not run …, run it now?"), one message per routine.

## Who may switch a routine on

Only a turn started by your own message. A routine an agent creates or changes for any other
reason (another agent asked, a routine run) stays off until you switch it on. Every change
by an agent shows up as a card in the project. This keeps agents from scheduling work for
each other without you noticing.

Deleting a project deletes its routines too; the delete dialog names them. To keep one, move
it to another project in the routine first.

Tests: `server/test/run-e2e.sh routines` (schedules, reporting, creation from chat, missed
runs).
