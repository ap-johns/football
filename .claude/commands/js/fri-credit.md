---
description: Friday footy credit — update the Credit spreadsheet from the sign-up thread and send the "fri credit" email, using the local footy-credit.mjs script
---

Run the Friday credit workflow with `footy-credit.mjs` in this directory. Do not use
any browser or claude.ai method. Proceed end to end without asking for confirmation,
except for new payments (step 2); the script sends the preview and the real email itself.

Extra instruction from John (may be empty): $ARGUMENTS

Steps:

1. Refresh the token:
   ```
   node footy-credit.mjs refresh-token
   ```

2. Check for payments before anything is written:
   ```
   node footy-credit.mjs mon payments
   ```
   (One command covers both days.) If it lists no payments, only hidden non-footy
   ones, carry on without asking. If it lists any, **stop here**: show John the
   table and flags as in `.claude/commands/js/payments.md`, and wait for his
   answer. Then apply or ignore what he says with `payments apply` / `payments
   ignore`, or leave any he wants to deal with later, and continue. Never apply
   without his yes. Applied now, the money lands in last week's Collected column,
   so it is in this week's email.

3. Get the player rows:
   ```
   node footy-credit.mjs fri get-players
   ```
   Build a lookup from name/abbreviation to row. Fixed facts for Friday:
   - "Guesty" = Neil Guest, row 39. A regular, not a guest.
   - Guy Fisher is row 41. A regular.
   - Michael Scott is row 20. He always pays for guest Bobby: if Bobby is on the
     list, write `20:2` and skip Bobby.
   - "Michael M" is a guest, not Michael Scott. Ciaran McAleer (row 13) always
     pays for him: if Michael M is on the list, write `13:2` and skip Michael M.

4. Find this week's sign-up thread:
   ```
   node footy-credit.mjs fri search-emails
   ```
   Subjects look like "Kelsey Kerridge Friday 25th Sept - 10". Ignore subjects
   containing "credit". The snippets usually hold the whole list; use
   `node footy-credit.mjs fri get-thread <threadId>` only if they don't.

5. Decide who played, in this order of authority:
   1. A teams-with-colours message posted on the day.
   2. Paul Buggs' latest tally ("10 + 1: …", "Add X to make 10", "Still on 9").
      Names after "Reserves" did not play.
   3. Individual replies, if neither exists.
   Cap at 10. Anyone not on the spreadsheet is a guest: skip them, write nothing,
   unless a rule or John's instruction says a regular pays for them (value 2 on the
   payer's row). If `$ARGUMENTS` says e.g. "charge andy r for mark r", give Andy
   Rutter value 2.

6. Commit any uncommitted `mon pick` changes first, so the push in the next step
   sends them too. Check:
   ```
   git status --short -- footy-credit.mjs players.mon.json .claude/commands data
   ```
   If anything is listed, look at `git diff` and commit those paths in their own commit
   with a short message describing the change (e.g. "Monday pick: …"), ending with
   the usual Co-Authored-By line. Don't commit anything else. Skip this if nothing
   is listed.

7. Run everything in one shot:
   ```
   node footy-credit.mjs fri run-all <row:val,...>
   ```
   e.g. `node footy-credit.mjs fri run-all 15:1,19:1,39:1,10:1,16:1,23:1,12:2,13:1,38:1`
   This copies the template, writes Played, hides old columns, builds the email,
   sends the preview to thejgs@gmail.com, sends to kkfrifooty@googlegroups.com,
   and rebuilds and pushes the credit pages.

8. Report back: the session date, any payments applied or ignored in step 2, any pick commit made in step 6, the players written (grouped by team if teams
   were posted), anyone skipped and why, which message you took the list from, and
   anything odd such as a player count that isn't 10 or a swap posted after a
   previous credit run.
