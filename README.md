## Isoft Expense AI

Reads supplier expense invoices (PDF or photo) with Claude and prepares a **draft**
Purchase Invoice or Journal Entry with the supplier, invoice number, lines, expense
account, deductible IVA and supplier withholding. A person always reviews and submits.

### Flow

1. **Expense Document → Upload invoices** (list view), or a new Expense Document with the file attached.
2. A background job (queue `long`) reads the file: `ai/extract.py` (call 1, the PDF goes to Claude, JSON comes back).
3. `ai/resolve.py`, no AI: supplier by NIF, duplicates (same file, same supplier + invoice number in a
   Purchase Invoice, invoice number in a Journal Entry reference), arithmetic, whether IVA is deductible
   (tax invoice addressed to the company's NIF), account from **Expense Account Rules**, then from the
   **supplier's history**.
4. `ai/classify.py` (call 2, text only) runs only for lines still without an account. It can only answer
   with an account listed in Expense AI Settings.
5. The accountant reviews (PDF on the left, fields on the right), then **Create draft**.
   "Remember for this supplier" on a line saves a rule. For a supplier whose lines go to several
   accounts, the rule is limited to the line's first meaningful word.
6. On submit, `ai/learn.py` records how many lines kept the suggested account (`lines_kept / lines_total`).

### Setup

1. `bench --site <site> set-config anthropic_api_key <key>` and `bench restart`.
2. **Expense AI Settings**: company, IVA account (345231), withholding account (3433) and rate,
   **Load expense accounts**, then remove the ones the AI must never use and write "Use for" notes.
   **Test connection**.
3. Give users the **Expense AI User** role (plus normal Purchase Invoice rights to submit).

### Accuracy test (creates nothing)

    cd sites
    ../env/bin/python ../apps/isoft_expense_ai/isoft_expense_ai/tools/evaluate.py --site <site> --limit 30

It runs past expense Journal Entries' attached PDFs through the pipeline (rules off, history only
from before each entry) and compares with what was booked. Each document costs one or two API calls.
