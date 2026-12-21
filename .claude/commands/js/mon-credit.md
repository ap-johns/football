---
description: Monday footy credit — update the Credit spreadsheet from the "Mondays list" thread and send the "mon credit" email, using the local footy-credit.mjs script
---

Run the Monday credit workflow with `footy-credit.mjs` in this directory. Do not use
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
   node footy-credit.mjs mon get-players
   ```
   Build a lookup from name/abbreviation to row (e.g. `Andy Rutter (AR)` → `ar` →
   row 10; no brackets → first name, e.g. `ruban`). John's shorthand in tallies:
   `js al dex rs ar cm mark steve luke greg hoss michael fin eugene`, plus
   `andy w`, `alex l`, `john h`. Fixed facts for Monday:
   - Michael Scott is row 17. He always pays for guest Bobby: if Bobby is on the
     list, write `17:2` and skip Bobby.

4. Find this week's sign-up thread:
   ```
   node footy-credit.mjs mon search-emails
   ```
   Subject is "Mondays list <date>". Ignore subjects containing "credit". The
   snippets usually hold the whole list; use
   `node footy-credit.mjs mon get-thread <threadId>` only if they don't, or if a
   late swap is suspected.

5. Decide who played, in this order of authority:
   1. The picker's teams message on the day (e.g. "Whites: … Darks: …"). John
      names the picker with "today's picker - xx".
   2. John's latest tally, including any "X out, Y in" swaps after it. Names after
      "reserves" did not play.
   3. Individual replies, if neither exists.
   Cap at 10. Anyone not on the spreadsheet is a guest: skip them, write nothing,
   unless a rule or John's instruction says a regular pays for them (value 2 on the
   payer's row).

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
   node footy-credit.mjs mon run-all <row:val,...>
   ```
   e.g. `node footy-credit.mjs mon run-all 12:1,33:1,22:1,27:1,28:1,26:1,11:1,17:1,16:1,29:1`
   This copies the template, writes Played, records the actual players in the
   `mon pick` trial ledger, hides old columns, builds the email, sends the preview
   to thejgs@gmail.com, sends to symbionicsfooty@googlegroups.com, and rebuilds
   and pushes the credit pages.

8. Report back: the session date, any payments applied or ignored in step 2, any pick commit made in step 6, the players written (grouped by team if teams
   were posted), anyone skipped and why, which message you took the list from, and
   anything odd such as a swap posted after a previous credit run (check the
   previous week's column if so).
