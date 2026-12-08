// Copyright (c) 2026, ISOFT and contributors
// For license information, please see license.txt

frappe.ui.form.on('Expense AI Settings', {
	setup(frm) {
		const company_filter = (extra) => () => ({ filters: Object.assign({ company: frm.doc.company, is_group: 0 }, extra || {}) });
		frm.set_query('iva_account', company_filter());
		frm.set_query('withholding_account', company_filter());
		frm.set_query('default_cost_center', company_filter());
		frm.set_query('account', 'accounts', company_filter({ root_type: 'Expense' }));
	},

	refresh(frm) {
		frm.add_custom_button(__('Load expense accounts'), () => {
			if (!frm.doc.company) {
				frappe.msgprint(__('Choose the company first.'));
				return;
			}
			frappe.call({
				method: 'isoft_expense_ai.api.expense_accounts',
				args: { company: frm.doc.company },
			}).then((r) => {
				const have = new Set((frm.doc.accounts || []).map((row) => row.account));
				let added = 0;
				(r.message || []).forEach((row) => {
					if (have.has(row.account)) return;
					const child = frm.add_child('accounts');
					child.account = row.account;
					child.subject_to_withholding = row.subject_to_withholding;
					child.enabled = 1;
					added += 1;
				});
				frm.refresh_field('accounts');
				frappe.show_alert({
					message: __('{0} accounts added. Remove the ones the AI should never use (payroll, bank, stock), then save.', [added]),
					indicator: 'green',
				}, 10);
			});
		});

		frm.add_custom_button(__('Test connection'), () => {
			frappe.call({ method: 'isoft_expense_ai.api.test_connection', freeze: true }).then((r) => {
				const m = r.message || {};
				frappe.msgprint(__('Connected to {0}. Test used {1} input and {2} output tokens.', [m.model, m.input_tokens, m.output_tokens]));
			});
		});
	},
});
