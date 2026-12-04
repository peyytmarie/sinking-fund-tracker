# Sinking Fund Tracker

A simple offline web app for tracking a group sinking fund: member contributions, member loans, loan interest, and the December distribution.

## Two ways to run it

**Online (shared with members):** the app is hosted on GitHub Pages and the data is stored in Firebase Firestore.
- The fund is **private**: only Google accounts you add in **Settings → Who can view** (plus the admin) can open it, in view-only mode. Anyone else sees a sign-in screen.
- Only admin Google accounts can **edit**. They're listed as hashes in `firebase-config.js`, and the Firestore rules in the Firebase console enforce this. Everyone uses the **Sign in** button.

**Local only:** if `firebase-config.js` still has the `PASTE_...` placeholders, or you double-click `index.html` on your computer, the app runs offline.
- Data is saved in that browser only.
- The header shows "Saved on this computer only".

In both modes, use **Settings → Export backup** regularly and keep the `.json` file somewhere safe. **Settings → Import backup** restores it. Importing while signed in as admin online uploads the data for everyone.

## Online setup (one time)

1. **Firebase:** at https://console.firebase.google.com, create a project. Google Analytics is not needed.
   - **Build → Firestore Database → Create database.** Production mode, region `asia-southeast1`.
   - **Build → Authentication → Get started → Sign-in method → Google → Enable.**
   - **Authentication → Settings → Authorized domains:** add `<your-github-username>.github.io`.
   - **Project settings → General → Your apps → Web (`</>`).** Register the app and copy the config values into `firebase-config.js`.
   - **Firestore → Rules:** paste `firestore.rules` with your admin email filled in, then **Publish**.
   - Add the SHA-256 hash of the admin email (lowercase) to `adminEmailHashes` in `firebase-config.js`. Run `printf '%s' 'name@gmail.com' | sha256sum`. Don't commit the plain email to this public repo.
2. **GitHub Pages:** push this folder to a GitHub repo, then go to **Settings → Pages → Deploy from branch → `main` / root**.
   - The site will be at `https://<your-github-username>.github.io/sinking-fund-tracker/`.
3. **Move your existing data:**
   - In the local copy, go to **Settings → Export backup**.
   - On the website, **Admin sign in**, then **Settings → Import backup**.

**Privacy:** the viewer list lives in Firestore (`access/viewers`), not in this repo. Friends need a Google account. Online, the app keeps no copy of the data in the browser.

## Fund rules built in

| Rule | Setting |
|---|---|
| Contribution | Each member picks a fixed amount per payday (minimum ₱300 per head; paydays are the 15th and end of month) |
| Contribution months | From the first contribution month to the last (November by default). December has no dues: it's for the year-end party and the share-out |
| Loan terms | 1 month @ 5%/mo, 2 months @ 4%/mo, 3 months @ 3%/mo |
| Loan cut-off | Every loan must be fully paid by the end of the last contribution month (Nov 30). So the last release is Oct 31 and October loans are 1 month only (September: up to 2 months) |
| Loan interest | Flat on principal: ₱10,000 × 4% × 2 mo = ₱800 interest, ₱10,800 total, paid in 2 equal monthly installments |
| Year-end retention | 10% of each member's contributions carries over to next year |
| Interest sharing | Divided equally per registered head |

You can change all of these in **Settings**. Each loan keeps the rate it was released at.

## How the numbers are computed

- **Cash on hand** = carry-over + contributions + top-ups + loan payments + other income − loans released − expenses − deductions
- **Total fund value** = cash on hand + unpaid loan principal
- **Net contribution (per member)** = contributions − their unpaid loan balance
- **Interest earned**: each loan payment is split between principal and interest in the same ratio as the loan (e.g. a 2-month loan is 800/10,800 interest)
- **Year-end:**
  - Total fund balance = carry-over + contributions + top-ups + interest + (other income − expenses) − deductions
  - Earnings pool = carry-over + interest + (other income − expenses), divided equally per head
  - Deductions are taken from the contributions of the members sharing them, split equally per member whatever their heads (each sharer's part = amount ÷ number of sharers). Each deduction can be shared by everyone or only some members.
  - Gross share = own contributions + own top-ups − share of deductions + per-head earnings × heads
  - Net share = gross share − 10% of own contributions (retained). Every member leaves a carry-over, including members who owe.
  - **Payout = net share − any unpaid loan balance**
  - **Owes the fund:** if a member's payout would be below zero (their share of deductions is more than their share of the fund), the app shows what they owe instead. They pay it in as a **top-up** so they close the year with no debt. Every member must leave their own 10% carry-over (loan or not), so if their share can't cover it, it's added to their top-up. Nobody covers another member's carry-over. The year can't be closed until every member who owes has a top-up recorded.

Last year's carry-over is shared per head along with the interest, so the fund never builds up money that belongs to nobody.

## Typical workflow

1. **Settings:** set the fund name, minimum per head per payday, schedule, and first and last contribution months.
2. **Members:** add each member with their number of heads and their chosen amount per payday. Set a **Start date** if they started mid-year. For someone joining next cycle, use a date in next year: they stay out of this year's heads, dues and payouts, and become active when you close the year.
3. Each payday, go to **Contributions → Record dues for many**. Uncheck anyone who didn't pay.
4. **Loans → New loan** to release a loan (the schedule preview shows due dates). Click **Pay** when installments come in.
5. **Ledger:** record bank fees or other income, or export a CSV.
   - **Settings → Fund deductions:** record money taken out of the fund for a group purpose (e.g. a year-end party downpayment). Tick who shares it (everyone by default). It shows in the Ledger and is taken from the sharers' contributions, split equally per member.
   - If someone ends up owing the fund, the Dashboard, their statement and Year-End show **Owes ₱X**. Click **Record top-up** (Year-End, their statement, or **Settings → Member top-ups**) when they pay; the amount owed is filled in for you.
6. **December → Year-End:** review and print the payout sheet, then **Close year**. This:
   - downloads a backup,
   - marks open loans as paid by payout deduction,
   - saves the payout record,
   - starts next year with the 10% carry-over,
   - resets the first contribution month to January (a late start like May only applies to the first year).

Click a member's name on the Dashboard to see a printable **statement** you can send them.
