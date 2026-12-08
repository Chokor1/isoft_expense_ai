## Isoft Expense AI

Reads supplier expense invoices (PDF or photo) with OpenAI or Claude and books them as a
**draft** Journal Entry (or Purchase Invoice) with the supplier, invoice number, expense
account per line, deductible IVA and supplier withholding, with the PDF attached.
Drafts are created automatically after reading; automatic submit is an option, off by default.

### Flow

1. **Expense Document → Upload invoices** (list view), or a new Expense Document with the file attached.
2. A background job (queue `long`) reads the file: `ai/extract.py` (call 1, the PDF goes to the provider, JSON comes back).
   `ai/llm.py` speaks to OpenAI (Responses API, strict JSON schema, `store: false`) or Claude.
3. `ai/resolve.py`, no AI: supplier by NIF, duplicates (same file, same supplier + invoice number in a
   Purchase Invoice, invoice number in a Journal Entry reference), arithmetic, whether IVA is deductible
   (tax invoice addressed to the company's NIF), account from **Expense Account Rules**, then from the
   **supplier's history**.
4. `ai/classify.py` (call 2, text only) runs only for lines still without an account. It can only answer
   with an account listed in Expense AI Settings.
5. With **Create the draft automatically** on (default), the draft is made as soon as every line has an
   account; if it cannot be made (no supplier found, say) the reason is added to the warnings and the
   accountant finishes it from the Expense Document (PDF on the left, fields on the right) with **Create draft**.
   No draft is made automatically when the file is not a supplier invoice (proforma, quote), holds
   several invoices, the totals do not add up, or the invoice number cannot be read (duplicates could
   not be checked); the reason is written in the warnings. Documents in a foreign currency are booked
   in company currency at the Currency Exchange rate, with the rate in the remark.
   With **Submit automatically** on, documents with status Ready (no warning, supplier found by NIF,
   all accounts high confidence) up to the set total are submitted straight away.
   "Remember for this supplier" on a line saves a rule. For a supplier whose lines go to several
   accounts, the rule is limited to the line's first meaningful word.
6. On submit, `ai/learn.py` records how many lines kept the suggested account (`lines_kept / lines_total`).

### Setup

1. OpenAI: paste the key in **Expense AI Settings → OpenAI API key** (model `gpt-5.6-luna` by default).
   Claude: `bench --site <site> set-config anthropic_api_key <key>`, `bench restart`, Provider = Anthropic.
2. **Expense AI Settings**: company, IVA account (345231), withholding account (3433) and rate,
   **Load expense accounts**, then remove the ones the AI must never use and write "Use for" notes.
   **Test connection**.
3. Give users the **Expense AI User** role (plus normal Journal Entry / Purchase Invoice rights).

### Accuracy test (creates nothing)

    cd sites
    ../env/bin/python ../apps/isoft_expense_ai/isoft_expense_ai/tools/evaluate.py --site <site> --limit 30

It runs past expense Journal Entries' attached PDFs through the pipeline (rules off, history only
from before each entry) and compares with what was booked. Each document costs one or two API calls.
