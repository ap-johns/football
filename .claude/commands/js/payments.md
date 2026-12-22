---
description: Footy payments — list incoming Starling transfers (read-only), suggest player and day, and only write to Collected after John confirms
---

Detect footy payments in John's Starling account with `footy-credit.mjs`. Reading the
bank is read-only. **Never write to either spreadsheet without John's explicit yes
for the specific payments in this conversation.**

Arguments (may be empty): $ARGUMENTS

1. Refresh the Google token, then list payments (pass through `--days N` or `--all`):
   ```
   node footy-credit.mjs refresh-token
   node footy-credit.mjs mon payments
   ```

2. Show John a table of the listed payments: #, date, amount, payer, reference,
   suggested player and day, and every `!` flag. Call out especially:
   - "Collected already has …": he may have entered it by hand already,
   - "no FRI/MON reference": assumed Monday, but could be non-footy,
   - "name guessed" / "from the reference" / "AMBIGUOUS" matches,
   - "Friday money: apply also takes £X off John": Friday money paid to John
     credits the payer and debits John's own Friday row by the same amount, so
     John can settle with Patrick later. This happens automatically on apply.
   Mention how many transfers were hidden as non-footy, but don't list their payers,
   references or amounts unless John asks (`--all`).

3. Ask John what to do with each one. Then, only with his answer:
   - `node footy-credit.mjs mon payments apply 1,3` uses the suggestions,
   - `node footy-credit.mjs mon payments apply 2=mon:15:20.00,fri:16:10.00` for a
     different player, day or split (rows are that sheet's rows),
   - `node footy-credit.mjs mon payments ignore 4,5` for non-footy or already-entered
     payments, so they stop showing.
   `apply` adds to whatever is already in Collected for the latest played session,
   and prints before + added = after for each cell. Add `--dry-run` to preview
   without writing.

4. After applying, offer to send the updated credit email to just the payers:
   ```
   node footy-credit.mjs mon payments notify
   ```
   lists, per day, the payments applied since that day's last group credit email
   and who would get it (anyone without an address in `players.<day>.json` is
   named and skipped). It sends nothing. Only with John's yes:
   `node footy-credit.mjs mon payments notify --send`. That sends the normal full
   credit email for each day, rebuilt from the sheet, with subject
   "mon credit (updated)" / "fri credit (updated)", to John with the payers in Bcc.
   Someone who paid for both days gets both.

Notes: Friday money should really be paid to Patrick (Paul organises, Patrick
collects). References `FRI`, `MON` or `FRI 20 MON 30` split a payment; no reference
means the payer's only learned day, else Monday. Every apply records the bank
name against the player and day in `~/.config/footy/payers.json`, so known payers
match directly next time. The Starling token, handled-payment state and learned payer names are in
`~/.config/footy/`, never in the repo; don't print the token.
