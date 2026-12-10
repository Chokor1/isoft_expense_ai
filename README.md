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

### Expense AI page (/app/expense-ai-center)

The accountant's inbox, in the Invenza layout (sidebar, light/dark from the desk theme).

* **Upload**: drop PDFs or photos anywhere on the page, paste a screenshot, or use
  Upload invoices. Files are private; reading starts straight away and the queue updates live.
* **Queue**: Inbox, Ready to approve, Needs attention, Booked by hand, Approved, Reported results.
* **Document**: opens only when a row is clicked (switching section closes it; Esc or ×
  too). The file sits beside a short summary: checks, net / IVA (deducted or kept in cost) /
  withholding / total, supplier, accounts, posting date, payment, and the exact Journal Entry
  that will be booked. "Edit invoice and lines" opens the full editor (opened by itself
  when the supplier or an account is missing); "Notes and history" holds notes, this
  supplier's last bookings and reading details.
* **Approve & submit**: saves any edits, rebuilds the draft if the AI's draft was not
  touched, creates and submits the Journal Entry in one step. The row is locked and the
  version checked, so a double click or a second person cannot book it twice.
* **Open journal entry**: the AI's draft (created if needed, after the duplicate check)
  opens in the Journal Entry form to edit and submit; submitting it there closes the
  document (`learn.on_submit`). Coming back to the tab refreshes the page.
* **Book by hand (empty entry)**, in the … menu: a linked draft with no accounts, for
  documents the AI cannot prepare; submitting it closes the document.
* **Delete**: pending documents only (with their draft and file); the uploader or an Accounts Manager.
* **Duplicates** (`ai/guard.py`): an invoice already in a submitted entry (same file, or same
  supplier + invoice number) cannot be approved, and its draft cannot be submitted from the
  Journal Entry form either (before_submit hook). Lookalikes ask for confirmation.
* **Report a bad result**: reasons + note per document; Insights shows accuracy, what went
  wrong, suppliers corrected most (add a rule from there), weekly outcomes and reading cost.
* **Account rules**: list, switch off, delete, or add a supplier (+ word) → account rule.

The app tile (Expense AI, green sparkles) is in the ISOFT app catalogue with
"promote when missing" off: it only shows where the app is installed.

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
