# MDF Trading demo

The public app is [mdf.sharifylabs.com](https://mdf.sharifylabs.com). Edit `app.yaml` and regenerate with the AppGen version pinned in `.appgen-version`. The AppGen source for this release is in the `mdf-payroll-payment-corrections` branch at `/opt/appgen/mdf-release`. Its licensed MDF example keeps its own installation header.

```bash
appgen="/opt/appgen/bin/appgen-$(cat .appgen-version)"
"$appgen" validate -f app.yaml
"$appgen" generate -f app.yaml -o generated --target linux
generated/deploy/linux/build.sh
```

Migration 006 assigns uncategorized legacy products to an **Uncategorized** category before enforcing the required category. The public demo was provisioned with the demo sign-ins, a company and the chart of accounts. Business records and uploads start empty.

The `demo/persistent` marker excludes MDF from the shared hourly reset. Normal deployments keep the active database. The activity generator is a historical fixture and is skipped for this demo.

Payroll has separate Employees, Payroll Sheets and Salary Advances pages. A new sheet starts with the current daily, weekly or Afghan Solar Hijri monthly period. It pulls in active employees on that cycle and their posted service work for the selected dates. Adjust paid days, bonuses, deductions and advance recovery before approving the sheet. Use **Pay** on an approved sheet to record the employee's payment.

Use **Delete sheet** in a sheet’s actions menu to remove an approved sheet before payments are recorded. Deletion reverses approval entries and releases linked work and recovered advances. Correct recorded payments in the employee’s **Payment history**. Changes to amount, date or account reverse the previous financial posting and write the corrected payment. Deleting a payment reverses it and restores the amount owed.

Migration 007 keeps previous sheets and payments. The upgrade creates a payable opening sheet when the earlier payroll screen already posted an outstanding balance. Days and commissions already accounted for are excluded from new salary charges.

The combined sales report uses posted sale lines and can be filtered by the sale date. An MDF factor receipt reduces the worker balance when the receipt selects that sale or uses its exact posted factor number. An external factor number continues to post as a sales department collection.

Stock Entries and Purchases use one warehouse per document. The line
picker lists stock cards in that warehouse. Use the plus button beside
the picker to open a stock card for a product there for the first time.
Migration 008 fills the warehouse on older documents when every line
used the same warehouse. Delivery Worker Settlements show the worker's
outstanding balance in AFN below the worker picker.
