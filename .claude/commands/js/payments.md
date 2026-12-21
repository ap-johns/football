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

Notes: Friday money should really be paid to Patrick (Paul organises, Patrick
collects). References `FRI`, `MON` or `FRI 20 MON 30` split a payment; no reference
means Monday. The Starling token, handled-payment state and learned payer names are in
`~/.config/footy/`, never in the repo; don't print the token.
