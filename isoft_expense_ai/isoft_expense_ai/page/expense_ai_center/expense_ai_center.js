// Expense AI — the accountant's inbox for supplier invoices read by AI.
// Drop files anywhere; check what the AI read beside the document; approve
// (create + submit the Journal Entry), book it by hand, or delete it.

const EAI = 'isoft_expense_ai.center.';
const ROUTE = 'expense-ai-center';
const UPLOAD_EXT = ['pdf', 'jpg', 'jpeg', 'png', 'webp'];

const STATUS = {
	'Queued': { label: __('Waiting'), tone: 'muted', icon: 'fa-clock' },
	'Reading': { label: __('Reading'), tone: 'info', icon: 'fa-circle-notch fa-spin' },
	'Needs Review': { label: __('Check'), tone: 'warn', icon: 'fa-eye' },
	'Ready': { label: __('Ready'), tone: 'brand', icon: 'fa-circle-check' },
	'Draft Created': { label: __('Draft ready'), tone: 'brand', icon: 'fa-file-lines' },
	'Manual': { label: __('By hand'), tone: 'violet', icon: 'fa-pen' },
	'Submitted': { label: __('Approved'), tone: 'ok', icon: 'fa-check' },
	'Failed': { label: __("Couldn't read"), tone: 'bad', icon: 'fa-triangle-exclamation' },
	'Duplicate': { label: __('Duplicate'), tone: 'bad', icon: 'fa-clone' },
};

const VIEWS = [
	{ key: 'inbox', label: __('Inbox'), icon: 'fa-inbox eai-i-brand', title: __('Inbox'), sub: __('Everything not yet booked') },
	{ key: 'ready', label: __('Ready to approve'), icon: 'fa-circle-check eai-i-ok', title: __('Ready to approve'), sub: __('Read cleanly; the entry is prepared') },
	{ key: 'attention', label: __('Needs attention'), icon: 'fa-triangle-exclamation eai-i-warn', title: __('Needs attention'), sub: __('Something to check before booking'), hot: true },
	{ key: 'manual', label: __('Booked by hand'), icon: 'fa-pen-to-square eai-i-violet', title: __('Booked by hand'), sub: __('Drafts an accountant is finishing in the form') },
	{ key: 'approved', label: __('Approved'), icon: 'fa-check-double eai-i-ok', title: __('Approved'), sub: __('Submitted entries') },
	{ key: 'reported', label: __('Reported results'), icon: 'fa-flag eai-i-bad', title: __('Reported results'), sub: __('Readings marked as bad, to improve the AI') },
];

function load_fonts() {
	const links = {
		'eai-fa6': 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
		'eai-inter': 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap',
	};
	for (const [id, href] of Object.entries(links)) {
		if (document.getElementById(id) || document.querySelector(`link[href="${href}"]`)) continue;
		const l = document.createElement('link');
		l.id = id; l.rel = 'stylesheet'; l.href = href;
		document.head.appendChild(l);
	}
}

frappe.pages[ROUTE].on_page_load = function (wrapper) {
	load_fonts();
	frappe.ui.make_app_page({ parent: wrapper, title: __('Expense AI'), single_column: true });
	wrapper.expense_ai = new ExpenseAICenter(wrapper);
};

frappe.pages[ROUTE].on_page_show = function (wrapper) {
	wrapper.expense_ai && wrapper.expense_ai.on_show();
};

function esc(v) { return frappe.utils.escape_html(v == null ? '' : String(v)); }
// window.flt understands the user's number format ("63 859,64").
function num(v) { return window.flt(v) || 0; }
function money(v, cur) { return format_currency(num(v), cur || undefined); }
function amount(v) { return format_number(num(v), null, 2); }
function when(v) { return v ? frappe.datetime.comment_when(v) : ''; }
function fdate(v) { return v ? frappe.datetime.str_to_user(v) : ''; }
function short_acc(a) { return (a || '').replace(/ - [A-Z0-9]{1,8}$/, ''); }

function api(method, args, opts) {
	opts = opts || {};
	return new Promise((resolve, reject) => {
		let settled = false;
		const req = frappe.call({
			method: EAI + method, args: args || {}, freeze: !!opts.freeze, freeze_message: opts.freeze_message,
			callback: (r) => { settled = true; resolve(r.message); },
			error: (e) => { settled = true; reject(e || new Error('failed')); },
		});
		// v13 skips both callbacks on some gateway errors; never leave a button spinning.
		req && req.always && req.always(() => { if (!settled) reject(new Error('request failed')); });
	});
}

class ExpenseAICenter {
	constructor(wrapper) {
		this.wrapper = wrapper;
		this.view = localStorage.getItem('eai_view') || 'inbox';
		this.search = '';
		this.rows = [];
		this.uploads = [];
		this.counts = {};
		this.current = null;
		this.doc = null;
		this.dirty = false;
		this.busy = false;
		this.controls = {};
		this.insight_days = 90;
		this.make_shell();
		this.bind_global();
		this.load_boot();
	}

	// ---------------------------------------------------------------- shell
	make_shell() {
		const nav = VIEWS.map(v => `
			<button class="eai-nav-link" data-view="${v.key}" data-title="${esc(v.label)}">
				<span class="eai-nav-icon"><i class="fa-solid ${v.icon}"></i></span>
				<span class="eai-nav-label">${esc(v.label)}</span>
				<span class="eai-nav-count ${v.hot ? 'hot' : ''}" data-count="${v.key}"></span>
			</button>`).join('');
		this.$root = $(`
		<div class="eai-root">
			<aside class="eai-sb">
				<div class="eai-brand">
					<a class="eai-brand-icon" href="/app/${ROUTE}" title="${__('Expense AI')}"><i class="fa-solid fa-wand-magic-sparkles"></i></a>
					<span class="eai-brand-text"><b>${__('Expense AI')}</b><small>${__('Supplier invoices')}</small></span>
				</div>
				<nav class="eai-nav">
					${nav}
					<div class="eai-nav-sep"></div>
					<button class="eai-nav-link" data-view="insights" data-title="${__('Insights')}">
						<span class="eai-nav-icon"><i class="fa-solid fa-chart-column eai-i-teal"></i></span>
						<span class="eai-nav-label">${__('Insights')}</span>
					</button>
					<button class="eai-nav-link" data-view="rules" data-title="${__('Account rules')}">
						<span class="eai-nav-icon"><i class="fa-solid fa-list-check eai-i-brand"></i></span>
						<span class="eai-nav-label">${__('Account rules')}</span>
					</button>
					<button class="eai-nav-link eai-only-settings" data-go="/app/expense-ai-settings" data-title="${__('Settings')}" style="display:none">
						<span class="eai-nav-icon"><i class="fa-solid fa-gear eai-i-muted"></i></span>
						<span class="eai-nav-label">${__('Settings')}</span>
					</button>
					<div class="eai-nav-sep"></div>
					<button class="eai-nav-link" id="eai-collapse" data-title="${__('Expand sidebar')}">
						<span class="eai-nav-icon"><i class="fa-solid fa-angles-left eai-i-muted"></i></span>
						<span class="eai-nav-label">${__('Collapse')}</span>
					</button>
				</nav>
				<div class="eai-sb-foot">
					<label class="eai-company" title="${__('Company')}">
						<i class="fa-solid fa-building"></i>
						<select class="eai-company-select" aria-label="${__('Company')}"></select>
					</label>
				</div>
			</aside>
			<main class="eai-main">
				<header class="eai-top"></header>
				<div class="eai-body"></div>
			</main>
			<div class="eai-drop"><div class="eai-drop-card"><i class="fa-solid fa-file-arrow-up"></i>
				<b>${__('Drop to read')}</b><span>${__('PDF or photo of a supplier invoice; several at once is fine')}</span></div></div>
			<input type="file" class="eai-file" multiple accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/*" hidden>
		</div>`).appendTo($(this.wrapper).find('.layout-main-section'));
		this.$top = this.$root.find('.eai-top');
		this.$body = this.$root.find('.eai-body');
		this.apply_collapsed(localStorage.getItem('eai_sb_collapsed') === '1');
	}

	bind_global() {
		const me = this;
		this.$root.on('click', '.eai-nav-link[data-view]', function () { me.set_view($(this).attr('data-view')); });
		this.$root.on('click', '.eai-nav-link[data-go]', function () { frappe.set_route($(this).attr('data-go')); });
		this.$root.on('click', '#eai-collapse', () => this.apply_collapsed(!$('body').hasClass('eai-sb-collapsed'), true));
		this.$root.on('change', '.eai-company-select', (e) => {
			this.company = e.target.value;
			localStorage.setItem('eai_company', this.company);
			this.current = null;
			this.render_view();
		});
		this.$root.find('.eai-file').on('change', (e) => { this.upload_files(e.target.files); e.target.value = ''; });

		// Links to desk documents open beside the inbox; the desk router would
		// otherwise take the whole tab (it ignores target=_blank).
		this.$root.on('click', 'a[data-newtab]', function (e) {
			if (e.ctrlKey || e.metaKey || e.button !== 0) return;
			e.preventDefault(); e.stopPropagation();
			window.open($(this).attr('href'), '_blank', 'noopener');
		});

		// Drag files anywhere on the page.
		let depth = 0;
		const has_files = (e) => Array.from((e.originalEvent.dataTransfer || {}).types || []).includes('Files');
		$(document).on('dragenter.eai', (e) => { if (!this.is_here() || !has_files(e)) return; depth++; this.$root.find('.eai-drop').addClass('on'); });
		$(document).on('dragover.eai', (e) => { if (this.is_here() && has_files(e)) e.preventDefault(); });
		$(document).on('dragleave.eai', (e) => { if (!this.is_here()) return; depth = Math.max(0, depth - 1); if (!depth) this.$root.find('.eai-drop').removeClass('on'); });
		$(document).on('drop.eai', (e) => {
			if (!this.is_here() || !has_files(e)) return;
			e.preventDefault(); depth = 0; this.$root.find('.eai-drop').removeClass('on');
			this.upload_files(e.originalEvent.dataTransfer.files);
		});
		// Paste a screenshot or a copied file.
		$(document).on('paste.eai', (e) => {
			if (!this.is_here() || $(e.target).is('input, textarea, [contenteditable]')) return;
			const files = Array.from((e.originalEvent.clipboardData || {}).files || []);
			if (files.length) { e.preventDefault(); this.upload_files(files); }
		});
		// Keyboard: / search, ↑/↓ move through the queue.
		$(document).on('keydown.eai', (e) => {
			if (!this.is_here() || $(e.target).is('input, textarea, select, [contenteditable]') || e.ctrlKey || e.metaKey || e.altKey) return;
			if ($('.modal.show').length) return;
			if (e.key === '/') { const $s = this.$top.find('.eai-search input'); if ($s.length) { e.preventDefault(); $s.focus(); } }
			if (e.key === 'Escape' && this.current && !$('body').hasClass('modal-open')) { e.preventDefault(); this.close_doc(); }
			if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'j' || e.key === 'k') {
				if (!this.rows.length) return;
				e.preventDefault();
				const i = this.rows.findIndex(r => r.name === this.current);
				const step = (e.key === 'ArrowDown' || e.key === 'j') ? 1 : -1;
				const next = this.rows[Math.min(this.rows.length - 1, Math.max(0, i + step))];
				next && this.select(next.name);
			}
		});

		// Navbar and body class follow the route (v13 routes with pushState and
		// never calls on_page_hide; 'page-change' fires after every route change).
		$(document).on('page-change', () => this.sync_chrome());

		frappe.realtime.on('expense_ai_update', (d) => this.on_update(d && d.name));

		// Back from the Journal Entry tab: show whether it was submitted there.
		document.addEventListener('visibilitychange', () => {
			if (document.visibilityState !== 'visible' || !this.is_here() || !this.boot || !this.$list) return;
			this.refresh_list();
			if (this.current && !this.dirty && !this.busy) this.load_doc(this.current, true);
		});
	}

	close_doc() {
		if (this.dirty && !confirm(__('You have unsaved changes on {0}. Leave them?', [this.current]))) return;
		this.dirty = false;
		this.current = null;
		this.doc = null;
		this.$list && this.$list.find('.eai-row').removeClass('selected');
		this.render_detail();
	}

	is_here() { return (frappe.get_route_str() || '').split('/')[0] === ROUTE; }

	sync_chrome() {
		const here = this.is_here();
		$('body').toggleClass('eai-page', here);
		if (here) this.apply_collapsed(localStorage.getItem('eai_sb_collapsed') === '1');
		else $('body').removeClass('eai-sb-collapsed');
	}

	on_show() {
		this.sync_chrome();
		if (this.boot) { this.refresh_list(true); if (this.current) this.load_doc(this.current, true); }
	}

	apply_collapsed(on, save) {
		$('body').toggleClass('eai-sb-collapsed', !!on && this.is_here());
		const $t = this.$root.find('#eai-collapse');
		$t.attr('data-title', on ? __('Expand sidebar') : __('Collapse sidebar'));
		$t.find('i').attr('class', 'fa-solid eai-i-muted ' + (on ? 'fa-angles-right' : 'fa-angles-left'));
		$t.find('.eai-nav-label').text(on ? __('Expand') : __('Collapse'));
		if (save) localStorage.setItem('eai_sb_collapsed', on ? '1' : '0');
	}

	async load_boot() {
		this.sync_chrome();
		try {
			this.boot = await api('boot');
		} catch (e) {
			this.$body.html(`<div class="eai-detail-empty"><div><i class="fa-solid fa-lock"></i>${__('You do not have access to Expense AI.')}</div></div>`);
			return;
		}
		const saved = localStorage.getItem('eai_company');
		this.company = this.boot.companies.includes(saved) ? saved : this.boot.company;
		this.$root.find('.eai-company-select').html(
			this.boot.companies.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('')).val(this.company);
		this.$root.find('.eai-only-settings').toggle(!!this.boot.can_settings);
		const q = frappe.urllib.get_arg('doc');
		if (q) { this.current = q; this.view = 'inbox'; }
		this.render_view();
	}

	set_view(view) {
		if (this.dirty && !confirm(__('You have unsaved changes on {0}. Leave them?', [this.current]))) return;
		this.dirty = false;
		this.view = view;
		localStorage.setItem('eai_view', view);
		// A new section starts with nothing open: the document opens on a click.
		this.current = null;
		this.doc = null;
		this.render_view();
	}

	render_view() {
		this.$root.find('.eai-nav-link').removeClass('active');
		this.$root.find(`.eai-nav-link[data-view="${this.view}"]`).addClass('active');
		if (this.view === 'insights') return this.render_insights();
		if (this.view === 'rules') return this.render_rules();
		const v = VIEWS.find(x => x.key === this.view) || VIEWS[0];
		this.$top.html(`
			<h1>${esc(v.title)}</h1><span class="eai-sub eai-view-sub">${esc(v.sub)}</span>
			<span class="eai-top-gap"></span>
			<label class="eai-search"><i class="fa-solid fa-magnifying-glass"></i>
				<input type="search" placeholder="${__('Supplier, invoice no., NIF, notes')}" value="${esc(this.search)}" aria-label="${__('Search')}">
				<kbd>/</kbd></label>
			<button class="eai-btn icon ghost eai-refresh" title="${__('Refresh')}"><i class="fa-solid fa-rotate-right"></i></button>
			<button class="eai-btn primary eai-upload"><i class="fa-solid fa-arrow-up-from-bracket"></i>${__('Upload invoices')}</button>`);
		this.$top.find('.eai-upload').on('click', () => this.pick_files());
		this.$top.find('.eai-refresh').on('click', () => { this.refresh_list(true); this.current && this.load_doc(this.current, true); });
		let t;
		this.$top.find('.eai-search input').on('input', (e) => {
			clearTimeout(t);
			t = setTimeout(() => { this.search = e.target.value; this.refresh_list(true); }, 250);
		});
		this.$body.html(`<section class="eai-list"><div class="eai-list-scroll"></div></section><section class="eai-detail"></section>`);
		this.$list = this.$body.find('.eai-list-scroll');
		this.$detail = this.$body.find('.eai-detail');
		this.$list.html(Array.from({ length: 6 }, () => `<div class="eai-row"><div class="eai-row-kind eai-skel"></div>
			<div class="eai-skel" style="height:12px;width:70%"></div><div></div><div class="eai-skel" style="height:10px;width:45%"></div></div>`).join(''));
		this.render_detail();
		this.refresh_list(true);
	}

	pick_files() { this.$root.find('.eai-file').trigger('click'); }

	// ---------------------------------------------------------------- queue
	async refresh_list(reset) {
		if (!this.company || !this.$list) return;
		const view = this.view;
		let data;
		try {
			data = await api('get_queue', { company: this.company, view, search: this.search || null, page_length: 80 });
		} catch (e) { return; }
		if (view !== this.view) return;
		this.rows = data.rows;
		this.counts = data.counts;
		this.render_counts();
		this.render_list();
		this.schedule_poll();
		if (!this.current) this.render_detail();
	}

	render_counts() {
		for (const v of VIEWS) {
			const n = this.counts[v.key] || 0;
			const show = ['inbox', 'ready', 'attention', 'manual', 'reported'].includes(v.key) && n;
			this.$root.find(`[data-count="${v.key}"]`).text(show ? (n > 99 ? '99+' : n) : '');
		}
		const sub = this.$top.find('.eai-view-sub');
		const reading = this.counts.reading || 0;
		const v = VIEWS.find(x => x.key === this.view);
		if (v && sub.length) sub.text(reading ? __('{0} · {1} being read now', [v.sub, reading]) : v.sub);
	}

	render_list() {
		const ups = this.uploads.filter(u => !u.done).map(u => `
			<div class="eai-row" data-upload="${u.id}">
				<div class="eai-row-kind ${u.kind}"><i class="fa-solid ${u.kind === 'pdf' ? 'fa-file-pdf' : 'fa-file-image'}"></i></div>
				<div class="eai-row-title pending">${esc(u.file.name)}</div>
				<div class="eai-row-right">${u.error ? `<span class="eai-pill bad"><i class="fa-solid fa-xmark"></i>${__('Failed')}</span>`
					: `<span class="eai-pill info"><i class="fa-solid fa-arrow-up"></i>${__('Uploading')}</span>`}</div>
				<div class="eai-row-meta">${esc(u.error || (Math.round(u.file.size / 1024) + ' KB'))}</div>
				<div class="eai-progress"><i style="width:${u.pct || 0}%"></i></div>
			</div>`).join('');
		if (!this.rows.length && !ups) {
			const filtered = this.search;
			this.$list.html(`<div class="eai-list-empty"><i class="fa-solid ${filtered ? 'fa-magnifying-glass' : 'fa-inbox'}"></i>
				${filtered ? __('Nothing matches “{0}”.', [esc(this.search)]) : this.view === 'inbox'
					? __('Nothing waiting. Drop invoices anywhere on this page.') : __('Nothing here.')}</div>`);
			return;
		}
		const html = this.rows.map(r => {
			const st = STATUS[r.status] || { label: r.status, tone: 'muted', icon: 'fa-circle' };
			const reading = ['Queued', 'Reading'].includes(r.status);
			const title = r.supplier || r.supplier_name_read;
			const flags = [];
			if (r.warning_count && !reading && r.status !== 'Submitted') flags.push(`<span class="w" title="${__('Checks to look at')}"><i class="fa-solid fa-triangle-exclamation"></i> ${r.warning_count}</span>`);
			if (r.has_notes) flags.push(`<span title="${__('Has notes')}"><i class="fa-regular fa-note-sticky"></i></span>`);
			if (r.feedback === 'Bad') flags.push(`<span class="b" title="${__('Reported as bad')}"><i class="fa-solid fa-flag"></i></span>`);
			return `
			<div class="eai-row ${r.name === this.current ? 'selected' : ''}" data-name="${esc(r.name)}" tabindex="-1">
				<div class="eai-row-kind ${r.kind}"><i class="fa-solid ${r.kind === 'pdf' ? 'fa-file-pdf' : 'fa-file-image'}"></i></div>
				<div class="eai-row-title ${title ? '' : 'pending'}">${esc(title || (reading ? __('Reading…') : __('Unknown supplier')))}</div>
				<div class="eai-row-amount">${r.grand_total ? esc(money(r.grand_total, r.currency)) : ''}</div>
				<div class="eai-row-meta">${esc([r.invoice_no, fdate(r.invoice_date)].filter(Boolean).join(' · ') || when(r.creation))}
					${flags.length ? `<span class="eai-row-flags">${flags.join('')}</span>` : ''}</div>
				<div class="eai-row-right"><span class="eai-pill ${st.tone}"><i class="fa-solid ${st.icon}"></i>${esc(st.label)}</span></div>
			</div>`;
		}).join('');
		this.$list.html(ups + html + (this.rows.length >= 80 ? `<div class="eai-list-more eai-empty-note">${__('Showing the latest 80. Search to find older ones.')}</div>` : ''));
		this.$list.find('.eai-row[data-name]').on('click', (e) => this.select($(e.currentTarget).attr('data-name')));
	}

	select(name) {
		if (name === this.current && this.doc) return;
		if (this.dirty && !confirm(__('You have unsaved changes on {0}. Leave them?', [this.current]))) return;
		this.dirty = false;
		this.current = name;
		this.$list.find('.eai-row').removeClass('selected');
		const $r = this.$list.find(`.eai-row[data-name="${CSS.escape(name)}"]`).addClass('selected');
		$r[0] && $r[0].scrollIntoView({ block: 'nearest' });
		this.load_doc(name);
	}

	schedule_poll() {
		clearTimeout(this._poll);
		const active = this.rows.some(r => ['Queued', 'Reading'].includes(r.status));
		if (active && this.is_here()) this._poll = setTimeout(() => this.refresh_list(), 6000);
	}

	on_update(name) {
		if (!this.is_here() || !this.$list) return;
		clearTimeout(this._upd);
		this._upd = setTimeout(() => {
			this.refresh_list();
			if (name && name === this.current && !this.dirty && !this.busy) this.load_doc(name, true);
		}, 400);
	}

	// ---------------------------------------------------------------- upload
	upload_files(files) {
		files = Array.from(files || []);
		if (!files.length) return;
		if (this.view === 'insights' || this.view === 'rules') { this.view = 'inbox'; this.render_view(); }
		const max = (this.boot && this.boot.max_file_mb || 20) * 1024 * 1024;
		for (const file of files) {
			const ext = (file.name.split('.').pop() || '').toLowerCase();
			if (!UPLOAD_EXT.includes(ext)) {
				frappe.show_alert({ message: __('{0}: only PDF and images (JPG, PNG, WEBP) can be read.', [esc(file.name)]), indicator: 'red' }, 6);
				continue;
			}
			if (file.size > max) {
				frappe.show_alert({ message: __('{0} is larger than {1} MB.', [esc(file.name), this.boot.max_file_mb]), indicator: 'red' }, 6);
				continue;
			}
			const u = { id: frappe.utils.get_random(8), file, kind: ext === 'pdf' ? 'pdf' : 'image', pct: 0 };
			this.uploads.unshift(u);
			this.send_file(u);
		}
		this.render_list();
	}

	send_file(u) {
		const form = new FormData();
		form.append('file', u.file, u.file.name);
		form.append('is_private', '1');
		form.append('folder', 'Home/Attachments');
		const xhr = new XMLHttpRequest();
		xhr.open('POST', '/api/method/upload_file', true);
		xhr.setRequestHeader('Accept', 'application/json');
		xhr.setRequestHeader('X-Frappe-CSRF-Token', frappe.csrf_token);
		xhr.upload.onprogress = (e) => {
			if (!e.lengthComputable) return;
			u.pct = Math.round(e.loaded / e.total * 90);
			this.$list && this.$list.find(`[data-upload="${u.id}"] .eai-progress i`).css('width', u.pct + '%');
		};
		const fail = (msg) => {
			u.error = msg || __('Upload failed');
			this.render_list();
			setTimeout(() => { u.done = true; this.render_list(); }, 8000);
		};
		xhr.onload = async () => {
			let url;
			try { url = JSON.parse(xhr.responseText).message.file_url; } catch (e) { /* below */ }
			if (xhr.status !== 200 || !url) {
				let msg;
				try { msg = JSON.parse(JSON.parse(xhr.responseText)._server_messages)[0]; msg = JSON.parse(msg).message; } catch (e) { /* plain */ }
				return fail(frappe.utils.strip_html(msg || __('Upload failed')));
			}
			try {
				const name = await api('upload', { file_url: url, company: this.company });
				u.done = true;
				frappe.show_alert({ message: __('{0} uploaded — the AI is reading it.', [esc(u.file.name)]), indicator: 'blue' }, 4);
				await this.refresh_list();
				if (!this.current || !this.doc || this.uploads.every(x => x.done)) this.select(name);
			} catch (e) { fail(__('Could not start reading')); }
		};
		xhr.onerror = () => fail(__('Network error'));
		xhr.send(form);
	}

	// ---------------------------------------------------------------- detail
	async load_doc(name, quiet) {
		if (!quiet) this.render_detail_loading();
		let doc;
		try {
			doc = await api('get_document', { name });
		} catch (e) {
			if (name === this.current) { this.current = null; this.doc = null; this.render_detail(); }
			return;
		}
		if (name !== this.current) return;
		this.doc = doc;
		this.dirty = false;
		this.render_detail();
	}

	render_detail_loading() {
		this.$detail.html(`<div class="eai-viewer"><div class="eai-viewer-bar"></div><div class="eai-viewer-stage"><div class="eai-skel" style="width:80%;height:70%"></div></div></div>
			<div class="eai-panel"><div class="eai-head"><div class="eai-skel" style="height:18px;width:60%"></div>
			<div class="eai-skel" style="height:11px;width:40%;margin-top:10px"></div></div>
			<div class="eai-section">${'<div class="eai-skel" style="height:30px;margin-bottom:10px"></div>'.repeat(4)}</div></div>`);
	}

	render_detail() {
		if (!this.$detail) return;
		const d = this.doc;
		if (!this.current || !d || d.name !== this.current) {
			if (!this.rows.length && this.view === 'inbox' && !this.search) {
				this.$detail.html(`<div class="eai-welcome"><div class="eai-welcome-card" role="button" tabindex="0">
					<i class="fa-solid fa-file-arrow-up"></i>
					<h2>${__('Drop supplier invoices here')}</h2>
					<p>${__('PDF or a photo. The AI reads it, finds the supplier, picks the expense accounts and prepares the journal entry. Nothing is booked until you approve it.')}</p>
					<span class="eai-btn primary"><i class="fa-solid fa-arrow-up-from-bracket"></i>${__('Choose files')}</span>
					<div class="eai-steps"><span><i class="fa-solid fa-upload"></i>${__('Upload')}</span><span><i class="fa-solid fa-eye"></i>${__('Check')}</span><span><i class="fa-solid fa-check"></i>${__('Approve')}</span></div>
				</div></div>`);
				this.$detail.find('.eai-welcome-card').on('click keydown', (e) => {
					if (e.type === 'click' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.pick_files(); }
				});
			} else {
				this.$detail.html(`<div class="eai-detail-empty"><div><i class="fa-regular fa-hand-pointer"></i>${__('Select a document on the left.')}</div></div>`);
			}
			return;
		}
		const st = STATUS[d.status] || { label: d.status, tone: 'muted', icon: 'fa-circle' };
		const reading = ['Queued', 'Reading'].includes(d.status);
		const cur = d.currency || d.company_currency;
		const read_name = d.supplier_name_read && d.supplier_name_read !== d.supplier_label ? d.supplier_name_read : '';
		this.$detail.html(`
			<div class="eai-viewer">
				<div class="eai-viewer-bar">
					<span class="name" title="${esc(d.file)}"><i class="fa-solid ${d.kind === 'pdf' ? 'fa-file-pdf' : 'fa-file-image'}"></i> ${esc((d.file || '').split('/').pop())}</span>
					${d.kind === 'image' ? `<button class="eai-btn sm icon ghost eai-rotate" title="${__('Rotate')}"><i class="fa-solid fa-rotate-right"></i></button>
						<button class="eai-btn sm icon ghost eai-zoom" title="${__('Zoom')}"><i class="fa-solid fa-magnifying-glass-plus"></i></button>` : ''}
					<a class="eai-btn sm icon ghost" href="${esc(d.file)}" target="_blank" rel="noopener" title="${__('Open in a new tab')}"><i class="fa-solid fa-up-right-from-square"></i></a>
				</div>
				<div class="eai-viewer-stage ${d.kind}">${d.kind === 'pdf'
					? `<iframe title="${__('Invoice')}" src="${esc(d.file)}#view=FitH&toolbar=1"></iframe>`
					: `<img alt="${__('Invoice')}" src="${esc(d.file)}">`}</div>
			</div>
			<div class="eai-panel">
				<div class="eai-panel-scroll">
					<div class="eai-head">
						<div class="eai-head-top">
							<div style="min-width:0">
								<h2>${esc(d.supplier_label || d.supplier_name_read || (reading ? __('Reading the document…') : __('Supplier not found')))}</h2>
								<div class="eai-head-sub">
									<span class="eai-pill ${st.tone}"><i class="fa-solid ${st.icon}"></i>${esc(st.label)}</span>
									${d.invoice_no ? `<span class="tnum">${esc(d.invoice_no)}</span>` : ''}
									${d.invoice_date ? `<span>${esc(fdate(d.invoice_date))}</span>` : ''}
								</div>
							</div>
							<div class="eai-head-total">${d.grand_total ? `<b>${esc(money(d.grand_total, cur))}</b><span>${__('Total')}</span>` : ''}</div>
							<button class="eai-btn sm icon ghost eai-close" title="${__('Close (Esc)')}" aria-label="${__('Close')}"><i class="fa-solid fa-xmark"></i></button>
						</div>
					</div>
					${this.html_alerts(d)}
					${reading ? this.html_reading(d) : this.html_body(d, cur, read_name)}
				</div>
				${this.html_actions(d)}
			</div>`);
		this.bind_detail(d);
	}

	html_reading(d) {
		return `<div class="eai-section"><div class="eai-alert info" style="margin:0"><i class="fa-solid fa-circle-notch fa-spin"></i>
			<div><b>${d.status === 'Queued' ? __('Waiting to be read') : __('The AI is reading this document')}</b>
			${__('Usually 20–60 seconds. This screen updates by itself; you can open other documents meanwhile.')}</div></div></div>`;
	}

	html_alerts(d) {
		const out = [];
		const link = (x) => !(x.doctype && x.name) ? ''
			: x.doctype === 'Expense Document' ? ` <a href="#" data-select="${esc(x.name)}">${__('Show')}</a>`
			: ` <a data-newtab href="/app/${frappe.router.slug(x.doctype)}/${encodeURIComponent(x.name)}">${__('Open')}</a>`;
		if (d.status === 'Submitted' && d.reference) {
			out.push(`<div class="eai-alert info" style="background:var(--eai-ok-soft);border-color:color-mix(in srgb,var(--eai-ok) 30%,transparent)">
				<i class="fa-solid fa-circle-check" style="color:var(--eai-ok)"></i><div><b style="color:var(--eai-ok)">${__('Booked')}</b>
				${__('{0} {1} was submitted', [esc(__(d.reference.doctype)), esc(d.reference.name)])}${d.approved_by ? ' ' + __('by {0}', [esc(frappe.user.full_name(d.approved_by))]) : ''}
				${d.approved_on ? ' · ' + esc(when(d.approved_on)) : ''}.${link(d.reference)}</div></div>`);
		}
		if (d.duplicates.block.length) {
			out.push(`<div class="eai-alert bad"><i class="fa-solid fa-ban"></i><div><b>${__('Already booked — this cannot be approved')}</b>
				<ul>${d.duplicates.block.map(x => `<li>${esc(x.message)}${link(x)}</li>`).join('')}</ul></div></div>`);
		}
		if (d.duplicates.warn.length && d.status !== 'Submitted') {
			out.push(`<div class="eai-alert warn"><i class="fa-solid fa-clone"></i><div><b>${__('Possible duplicate')}</b>
				<ul>${d.duplicates.warn.map(x => `<li>${esc(x.message)}${link(x)}</li>`).join('')}</ul>
				${__('Approving will ask you to confirm.')}</div></div>`);
		}
		if (d.status === 'Failed' && d.error) {
			out.push(`<div class="eai-alert bad"><i class="fa-solid fa-triangle-exclamation"></i><div><b>${__('The document could not be read')}</b>${esc(d.error)}</div></div>`);
		}
		if (d.reference && d.reference.edited && d.status !== 'Submitted') {
			out.push(`<div class="eai-alert info"><i class="fa-solid fa-pen"></i><div><b>${__('Edited in the form')}</b>
				${__('{0} was changed by hand, so the fields here are locked. Approve submits it as it is.', [esc(d.reference.name)])}${link(d.reference)}</div></div>`);
		}
		return out.join('');
	}

	/** The summary to approve from; the full editor and the extras open on demand. */
	html_body(d, cur, read_name) {
		const checks = d.status === 'Submitted' ? [] : (d.warnings || []);
		const lines = d.lines || [];
		const can = d.can;
		const e = d.entry || {};
		const has_iva = num(d.iva_total) > 0.004;
		const accounts = [...new Set(lines.map(l => short_acc(l.account)).filter(Boolean))];
		const missing_acc = lines.some(l => !l.account);
		// Open the editor straight away when the entry cannot be made as it is.
		const open_edit = can.edit && (!d.supplier && !d.paid_with || missing_acc || !lines.length);
		const posting = e.posting_date || d.posting_date;
		const notes_n = (d.notes || '').trim() ? 1 : 0;
		return `
		${checks.length ? `<div class="eai-section tight">
			<ul class="eai-checks">${checks.map((w, i) => `<li ${i > 1 ? 'data-more hidden' : ''}><i class="fa-solid fa-circle-exclamation"></i><span>${esc(w)}</span></li>`).join('')}</ul>
			${checks.length > 2 ? `<button class="eai-toggle-more">${__('Show all {0} checks', [checks.length])}</button>` : ''}
		</div>` : ''}
		<div class="eai-section tight">
			<div class="eai-sum">
				<div><span>${__('Net')}</span><b>${esc(money(d.net_total, cur))}</b></div>
				<div><span>IVA</span><b>${esc(money(d.iva_total, cur))}</b>${has_iva ? `<em class="${d.is_valid_tax_invoice ? 'ok' : 'warn'}">${d.is_valid_tax_invoice ? __('deducted') : __('kept in cost')}</em>` : ''}</div>
				<div><span>${__('Withholding')}</span><b>${esc(money(d.withholding_total, cur))}</b></div>
				<div class="total"><span>${__('Total')}</span><b>${esc(money(d.grand_total, cur))}</b></div>
			</div>
			<dl class="eai-sum-dl">
				<dt>${__('Supplier')}</dt><dd>${d.supplier ? esc(d.supplier_label || d.supplier)
					: `<span class="warn">${d.paid_with ? __('None: paid with {0}', [esc(d.paid_with)]) : __('Not found')}</span>${read_name || d.supplier_nif ? ` <span class="sub">${__('read')}: ${esc(read_name || '')}${d.supplier_nif ? ' · NIF ' + esc(d.supplier_nif) : ''}</span>` : ''}`}</dd>
				<dt>${__('Accounts')}</dt><dd>${accounts.length ? esc(accounts.join(', ')) : `<span class="warn">${__('To choose')}</span>`}${missing_acc && accounts.length ? ` <span class="warn">· ${__('some lines have none')}</span>` : ''}</dd>
				<dt>${__('Posting date')}</dt><dd>${posting ? esc(fdate(posting)) : esc(this.boot.posting_date_from === 'Invoice date' ? __('The invoice date') : __('The day it is approved'))}</dd>
				<dt>${__('Payment')}</dt><dd>${d.paid_with ? esc(d.paid_with) : __('Owed to the supplier')}</dd>
			</dl>
		</div>
		<div class="eai-section tight">
			<div class="eai-section-h"><h3>${d.reference && d.reference.docstatus === 1 ? __('Booked entry') : d.reference ? __('Draft entry') : __('Entry to be created')}</h3>
				<span class="aside">${d.reference ? `<a data-newtab href="/app/${frappe.router.slug(d.reference.doctype)}/${encodeURIComponent(d.reference.name)}">${esc(d.reference.name)} <i class="fa-solid fa-arrow-up-right-from-square" style="font-size:10px"></i></a>`
					: esc(e.target || '')}</span></div>
			${this.html_entry(e, d)}
		</div>
		<div class="eai-section tight eai-quick">
			${can.edit ? `<button class="eai-btn sm ghost eai-edit-toggle" aria-expanded="${open_edit ? 'true' : 'false'}"><i class="fa-solid fa-pen"></i>${__('Edit invoice and lines')}</button>` : ''}
			<button class="eai-btn sm ghost eai-extra-toggle" aria-expanded="false"><i class="fa-regular fa-note-sticky"></i>${__('Notes and history')}${notes_n ? ' <span class="eai-dot"></span>' : ''}</button>
		</div>
		<div class="eai-edit" ${open_edit ? '' : 'hidden'}>
			${this.html_invoice(d, cur, read_name)}
			${this.html_lines(d)}
		</div>
		<div class="eai-extra" hidden>
			${this.html_recent(d)}
			<div class="eai-section">
				<div class="eai-section-h"><h3>${__('Notes')}</h3><span class="aside eai-notes-state"></span></div>
				<textarea class="eai-plain eai-notes" rows="2" placeholder="${__('For the team: what you checked, who to ask, why it was booked this way')}">${esc(d.notes || '')}</textarea>
			</div>
			${this.html_meta(d)}
		</div>
		<div class="eai-section tight">
			<div class="eai-section-h"><h3>${__('How did the AI do?')}</h3>
				<span class="aside">${d.feedback_by ? esc(frappe.user.full_name(d.feedback_by)) + ' · ' + esc(when(d.feedback_on)) : ''}</span></div>
			${this.html_feedback(d)}
		</div>`;
	}

	html_invoice(d, cur, read_name) {
		const can = d.can;
		return `<div class="eai-section">
			<div class="eai-section-h"><h3>${__('Invoice')}</h3></div>
			<div class="eai-grid">
				<div class="eai-f full" data-f="supplier"><label>${__('Supplier')}</label><div class="c"></div>
					${read_name || d.supplier_nif ? `<div class="hint ${!d.supplier ? 'warn' : ''}">${__('Read on the invoice')}: ${esc(read_name || '')}${d.supplier_nif ? ' · NIF ' + esc(d.supplier_nif) : ''}</div>` : ''}</div>
				<div class="eai-f" data-f="invoice_no"><label>${__('Invoice number')}</label><div class="c"></div></div>
				<div class="eai-f" data-f="doc_type"><label>${__('Document type')}</label><div class="c"></div></div>
				<div class="eai-f" data-f="invoice_date"><label>${__('Invoice date')}</label><div class="c"></div></div>
				<div class="eai-f" data-f="posting_date"><label>${__('Posting date')}</label><div class="c"></div>
					<div class="hint">${d.posting_date ? '' : (this.boot.posting_date_from === 'Invoice date' ? __('Empty: the invoice date') : __('Empty: the day it is approved'))}</div></div>
				<div class="eai-f" data-f="paid_with"><label>${__('Paid with')}</label><div class="c"></div>
					<div class="hint">${__('Empty: owed to the supplier')}</div></div>
				<div class="eai-f" data-f="cost_center"><label>${__('Cost center')}</label><div class="c"></div></div>
				<div class="eai-f" data-f="currency"><label>${__('Currency')}</label><div class="c"></div></div>
				<div class="eai-f" style="align-self:center"><label class="eai-check"><input type="checkbox" data-check="is_valid_tax_invoice" ${d.is_valid_tax_invoice ? 'checked' : ''} ${can.edit ? '' : 'disabled'}>
					${__('IVA is deductible')}</label></div>
			</div>
			<div class="eai-totals">
				<div class="eai-f" data-f="net_total"><label>${__('Net')}</label><div class="c"></div></div>
				<div class="eai-f" data-f="iva_total"><label>IVA</label><div class="c"></div></div>
				<div class="eai-f computed"><label>${__('Withholding')}</label><div class="ro">${esc(money(d.withholding_total, cur))}</div></div>
				<div class="eai-f" data-f="grand_total"><label>${__('Total')}</label><div class="c"></div></div>
			</div>
		</div>`;
	}

	html_lines(d) {
		const can = d.can;
		const lines = d.lines || [];
		return `<div class="eai-section">
			<div class="eai-section-h"><h3>${__('Lines and accounts')}</h3>
				<span class="aside">${can.edit ? `<button class="eai-btn sm ghost eai-add-line"><i class="fa-solid fa-plus"></i>${__('Add line')}</button>` : ''}</span></div>
			<div class="eai-lines">
				<div class="eai-lines-head"><span></span><span></span><span>${__('Description, then account')}</span><span class="num">${__('Net')}</span><span class="num">IVA</span></div>
				<div class="eai-lines-body">${lines.map((l, i) => this.html_line(l, i, can)).join('') || `<div class="eai-empty-note eai-no-lines">${__('No lines were read.')}</div>`}</div>
			</div>
		</div>`;
	}

	html_recent(d) {
		const recent = d.recent || [];
		if (!recent.length) return '';
		return `<div class="eai-section">
			<div class="eai-section-h"><h3>${__('This supplier before')}</h3></div>
			<ul class="eai-recent">${recent.map(r => `<li><span><a data-newtab href="/app/journal-entry/${encodeURIComponent(r.reference_name || '')}">${esc(r.reference_name || r.name)}</a>
				· ${esc(r.invoice_no || '')} · ${esc(fdate(r.invoice_date))}</span><span class="tnum">${esc(money(r.grand_total, r.currency))}</span>
				<span class="acc">${esc(r.accounts.map(short_acc).join(', ') || '—')}${r.is_manual ? ' · ' + __('by hand') : ''}</span></li>`).join('')}</ul>
		</div>`;
	}

	html_meta(d) {
		return `<div class="eai-section">
			<dl class="eai-meta">
				<dt>${__('Uploaded')}</dt><dd>${esc(frappe.user.full_name(d.owner))} · ${esc(when(d.creation))}</dd>
				${d.model ? `<dt>${__('Read by')}</dt><dd>${esc(d.model)} · ${d.ai_calls || 1} ${d.ai_calls === 1 ? __('call') : __('calls')}${d.cost != null ? ` · ≈ US$ ${d.cost.toFixed(3)}` : ''}</dd>` : ''}
				${d.status === 'Submitted' && d.lines_total ? `<dt>${__('Accounts kept')}</dt><dd>${__('{0} of {1} lines on the suggested account', [d.lines_kept, d.lines_total])}</dd>` : ''}
				<dt>${__('Document')}</dt><dd><a data-newtab href="/app/expense-document/${encodeURIComponent(d.name)}">${esc(d.name)}</a></dd>
			</dl>
		</div>`;
	}

	html_line(l, i, can) {
		const changed = l.suggested_account && l.account && l.account !== l.suggested_account;
		const src = l.account_source || '';
		const conf = l.confidence ? ' · ' + __(l.confidence) : '';
		return `<div class="eai-line" data-i="${i}">
				${can.edit ? `<div class="c-desc"></div>` : `<div class="eai-line-desc">${esc(l.description || '')}</div>`}
				${can.edit ? `<button class="eai-line-del" title="${__('Remove line')}"><i class="fa-solid fa-xmark"></i></button>` : '<span></span>'}
				<div class="c-acc"></div>
				<div class="c-net num"></div>
				<div class="c-iva num"></div>
				<div class="eai-line-meta">
					${src ? `<span class="eai-src ${esc(src)} ${l.confidence === 'low' ? 'low' : ''}" title="${esc(l.reason || '')}">${esc(__(src))}${esc(conf)}</span>` : ''}
					${changed ? `<span class="eai-src changed" title="${__('AI suggested')}: ${esc(l.suggested_account)}">${__('Changed')}</span>` : ''}
					<label class="eai-mini-toggle" title="${__('Withholding (retenção) applies to this line')}"><input type="checkbox" data-lf="withholding" ${l.withholding ? 'checked' : ''} ${can.edit ? '' : 'disabled'}>${__('Withholding')}</label>
					<label class="eai-mini-toggle" title="${__('Next time, book this supplier’s similar lines to the same account')}"><input type="checkbox" data-lf="remember" ${l.remember ? 'checked' : ''} ${can.edit ? '' : 'disabled'}>${__('Remember')}</label>
				</div>
			</div>`;
	}

	html_entry(e, d) {
		if (!e || (!e.rows && !e.problem)) return `<div class="eai-empty-note">${__('Shown once the document is read.')}</div>`;
		if (e.target && e.target !== 'Journal Entry' && !d.reference) {
			return `<div class="eai-empty-note">${__('A {0} will be created from these lines.', [__(e.target)])}</div>`;
		}
		const cur = d.company_currency;
		const diff = Math.abs(num(e.debit) - num(e.credit)) > 0.009;
		const rows = (e.rows || []).map(r => `<tr>
			<td><span class="acc ${r.account ? '' : 'missing'}">${r.account ? esc(short_acc(r.account)) : __('Account to choose')}</span>
				${r.party ? `<span class="rem">${esc(r.party)}</span>` : r.remark ? `<span class="rem note" title="${esc(r.remark)}">${esc(r.remark).slice(0, 90)}</span>` : ''}</td>
			<td class="num">${num(r.debit) ? esc(amount(r.debit)) : ''}</td>
			<td class="num">${num(r.credit) ? esc(amount(r.credit)) : ''}</td></tr>`).join('');
		return `${e.problem ? `<div class="eai-alert warn" style="margin:0 0 10px"><i class="fa-solid fa-circle-exclamation"></i><div>${esc(e.problem)}</div></div>` : ''}
			${rows ? `<div class="eai-je-box">
			<div class="eai-je-meta"><span>${__('Posting date')} <b>${esc(fdate(e.posting_date))}</b></span><span>${__('Reference')} <b>${esc(e.reference || '')}</b></span></div>
			<table class="eai-je"><thead><tr><th>${__('Account')}</th><th class="num">${__('Debit')} (${esc(cur)})</th><th class="num">${__('Credit')} (${esc(cur)})</th></tr></thead>
			<tbody>${rows}</tbody>
			<tfoot><tr><td>${diff ? `<span class="eai-unbalanced"><i class="fa-solid fa-scale-unbalanced"></i> ${__('Not balanced')}</span>` : __('Total')}</td>
				<td class="num">${esc(amount(e.debit))}</td><td class="num">${esc(amount(e.credit))}</td></tr></tfoot></table></div>` : ''}`;
	}

	html_feedback(d) {
		const reasons = (d.feedback_reasons || '').split('\n').filter(Boolean);
		const bad = d.feedback === 'Bad';
		return `<div class="eai-fb">
			<div class="eai-fb-choice">
				<button class="eai-btn sm eai-fb-good ${d.feedback === 'Good' ? 'on good' : ''}" ${d.can.feedback ? '' : 'disabled'}><i class="fa-regular fa-thumbs-up"></i>${__('Read correctly')}</button>
				<button class="eai-btn sm eai-fb-bad ${bad ? 'on bad' : ''}" ${d.can.feedback ? '' : 'disabled'}><i class="fa-regular fa-thumbs-down"></i>${__('Report a bad result')}</button>
			</div>
			<div class="eai-fb-form" ${bad ? '' : 'hidden'}>
				<div class="eai-chips">${this.boot.feedback_reasons.map(r => `<button class="eai-chip ${reasons.includes(r) ? 'on' : ''}" data-r="${esc(r)}">${esc(__(r))}</button>`).join('')}</div>
				<textarea class="eai-plain eai-fb-note" rows="2" placeholder="${__('What was wrong, and what it should have been')}">${esc(d.feedback_note || '')}</textarea>
				<div style="display:flex;gap:8px;margin-top:8px"><button class="eai-btn sm primary eai-fb-send">${bad ? __('Update report') : __('Send report')}</button>
				${bad ? `<button class="eai-btn sm ghost eai-fb-clear">${__('Withdraw')}</button>` : ''}</div>
			</div>
		</div>`;
	}

	html_actions(d) {
		const can = d.can;
		if (d.status === 'Submitted') {
			return `<div class="eai-actions"><span class="eai-done"><i class="fa-solid fa-circle-check"></i>${__('Approved')}</span>
				<span class="grow"></span>${d.reference ? `<a class="eai-btn" data-newtab href="/app/${frappe.router.slug(d.reference.doctype)}/${encodeURIComponent(d.reference.name)}">${__('Open {0}', [esc(d.reference.name)])}</a>` : ''}</div>`;
		}
		const blocked = d.duplicates.block.length;
		let why = '';
		if (blocked) why = __('Already booked');
		else if (['Queued', 'Reading'].includes(d.status)) why = __('Still reading');
		else if (d.status === 'Failed') why = __('Read again or book it by hand');
		else if (d.entry && d.entry.problem && !(d.reference && d.reference.edited)) why = d.entry.problem;
		const can_approve = can.approve && !blocked && !(['Queued', 'Reading', 'Failed'].includes(d.status));
		return `<div class="eai-actions">
			<button class="eai-btn approve eai-approve" ${can_approve ? '' : 'disabled'} title="${esc(why)}"><i class="fa-solid fa-check"></i>${__('Approve & submit')}</button>
			<button class="eai-btn eai-open-entry" ${can.manual && !blocked ? '' : 'disabled'} title="${d.reference ? esc(d.reference.name) + ': ' : ''}${__('Edit and submit it in the Journal Entry form. Submitting it there closes this document.')}"><i class="fa-solid fa-arrow-up-right-from-square"></i>${__('Open journal entry')}</button>
			<span class="grow"></span>
			<span class="eai-dirty-slot">${why && !can_approve ? `<span class="why">${esc(why).slice(0, 60)}</span>` : ''}</span>
			<div class="eai-menu-wrap">
				<button class="eai-btn icon eai-more" title="${__('More')}" aria-haspopup="true"><i class="fa-solid fa-ellipsis"></i></button>
				<div class="eai-menu" role="menu">
					<button data-act="manual" ${can.manual && !d.reference ? '' : 'disabled'} title="${__('An empty linked entry, to book it by hand')}"><i class="fa-solid fa-pen-to-square"></i>${__('Book by hand (empty entry)')}</button>
					<button data-act="read_again" ${can.read_again ? '' : 'disabled'}><i class="fa-solid fa-rotate"></i>${__('Read again')}</button>
					<button data-act="form"><i class="fa-solid fa-table-list"></i>${__('Open full form')}</button>
					<hr>
					<button data-act="delete" class="danger" ${can.delete ? '' : 'disabled'}><i class="fa-solid fa-trash-can"></i>${__('Delete document')}</button>
				</div>
			</div>
		</div>`;
	}

	bind_detail(d) {
		const $d = this.$detail;
		this.controls = {};
		this.line_controls = [];
		const can = d.can;
		const mark = () => this.mark_dirty();
		const company = d.company;

		// header fields as Frappe controls (theme, Link search, date picker)
		const field = (fieldname, df) => {
			const $c = $d.find(`.eai-f[data-f="${fieldname}"] .c`);
			if (!$c.length) return;
			const ctrl = frappe.ui.form.make_control({
				parent: $c, render_input: true, only_input: true,
				df: Object.assign({ fieldname, read_only: can.edit ? 0 : 1 }, df, { change: () => this.changed(ctrl) }),
			});
			this.prime(ctrl, d[fieldname], df.fieldtype);
			if (!can.edit) ctrl.$input && ctrl.$input.prop('disabled', true);
			this.controls[fieldname] = ctrl;
		};
		if (!['Queued', 'Reading'].includes(d.status)) {
			field('supplier', { fieldtype: 'Link', options: 'Supplier', placeholder: __('Choose the supplier') });
			field('invoice_no', { fieldtype: 'Data' });
			field('doc_type', { fieldtype: 'Select', options: ['', 'FT', 'FR', 'FS', 'NC', 'ND', 'VD', 'Recibo', 'Other'] });
			field('invoice_date', { fieldtype: 'Date' });
			field('posting_date', { fieldtype: 'Date' });
			field('paid_with', { fieldtype: 'Link', options: 'Mode of Payment' });
			field('cost_center', { fieldtype: 'Link', options: 'Cost Center', get_query: () => ({ filters: { company, is_group: 0 } }) });
			field('currency', { fieldtype: 'Link', options: 'Currency' });
			for (const f of ['net_total', 'iva_total', 'grand_total']) field(f, { fieldtype: 'Float', precision: 2 });
			(d.lines || []).forEach((l, i) => this.make_line_controls(d, l, i));
		}

		$d.find('a[data-select]').on('click', (e) => {
			e.preventDefault();
			const name = $(e.currentTarget).attr('data-select');
			if (this.rows.some(r => r.name === name)) return this.select(name);
			this.current = null; this.doc = null; this.search = name; this.view = 'inbox';
			this.render_view();
		});
		$d.find('[data-check]').on('change', mark);
		$d.find('[data-lf]').on('change', mark);
		$d.find('.eai-toggle-more').on('click', (e) => { $d.find('[data-more]').prop('hidden', false); $(e.currentTarget).remove(); });
		$d.find('.eai-line-del').on('click', (e) => { $(e.currentTarget).closest('.eai-line').addClass('removed').hide(); mark(); });
		$d.find('.eai-add-line').on('click', () => this.add_line(d));

		// image viewer
		let rot = 0;
		$d.find('.eai-rotate').on('click', () => { rot = (rot + 90) % 360; $d.find('.eai-viewer-stage img').css('transform', `rotate(${rot}deg)`); });
		const zoom = () => $d.find('.eai-viewer-stage').toggleClass('zoom');
		$d.find('.eai-zoom').on('click', zoom);
		$d.find('.eai-viewer-stage img').on('click', zoom);

		// notes save on their own, so they never block an approval
		$d.find('.eai-notes').on('blur', (e) => this.save_notes(e.target.value));

		// feedback
		$d.find('.eai-fb-good').on('click', () => this.send_feedback(d.feedback === 'Good' ? '' : 'Good'));
		$d.find('.eai-fb-bad').on('click', () => $d.find('.eai-fb-form').prop('hidden', (i, h) => !h));
		$d.find('.eai-chip').on('click', (e) => $(e.currentTarget).toggleClass('on'));
		$d.find('.eai-fb-send').on('click', () => {
			const reasons = $d.find('.eai-chip.on').map((i, el) => $(el).attr('data-r')).get();
			const note = $d.find('.eai-fb-note').val();
			if (!reasons.length && !note) { frappe.show_alert({ message: __('Pick what was wrong, or write a note.'), indicator: 'orange' }); return; }
			this.send_feedback('Bad', reasons, note);
		});
		$d.find('.eai-fb-clear').on('click', () => this.send_feedback(''));

		// actions
		$d.find('.eai-approve').on('click', () => this.approve());
		$d.find('.eai-open-entry').on('click', () => this.open_entry());
		$d.find('.eai-close').on('click', () => this.close_doc());
		const toggle = (btn, sel) => $d.find(btn).on('click', (ev) => {
			const $p = $d.find(sel);
			const show = $p.prop('hidden');
			$p.prop('hidden', !show);
			$(ev.currentTarget).attr('aria-expanded', show ? 'true' : 'false');
			if (show) $p[0].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
		});
		toggle('.eai-edit-toggle', '.eai-edit');
		toggle('.eai-extra-toggle', '.eai-extra');
		const $menu = $d.find('.eai-menu');
		$d.find('.eai-more').on('click', (e) => { e.stopPropagation(); $menu.toggleClass('open'); });
		$(document).off('click.eaimenu').on('click.eaimenu', () => $menu.removeClass('open'));
		$menu.on('click', 'button[data-act]', (e) => {
			$menu.removeClass('open');
			const act = $(e.currentTarget).attr('data-act');
			if (act === 'read_again') this.read_again();
			if (act === 'manual') this.make_manual();
			if (act === 'delete') this.delete_doc();
			if (act === 'form') window.open(`/app/expense-document/${encodeURIComponent(d.name)}`, '_blank', 'noopener');
		});
	}

	make_line_controls(d, l, i) {
		const $tr = this.$detail.find(`.eai-line[data-i="${i}"]`);
		const can = d.can;
		const company = d.company;
		const mk = (sel, df, value) => {
			const $c = $tr.find(sel);
			if (!$c.length) return null;
			const ctrl = frappe.ui.form.make_control({
				parent: $c, render_input: true, only_input: true,
				df: Object.assign({ read_only: can.edit ? 0 : 1 }, df, { change: () => this.changed(ctrl) }),
			});
			this.prime(ctrl, value, df.fieldtype);
			if (!can.edit) ctrl.$input && ctrl.$input.prop('disabled', true);
			return ctrl;
		};
		this.line_controls[i] = {
			name: l.name,
			description: mk('.c-desc', { fieldtype: 'Data', fieldname: 'description', placeholder: __('Description') }, l.description),
			account: mk('.c-acc', {
				fieldtype: 'Link', options: 'Account', fieldname: 'account', placeholder: __('Expense account'),
				get_query: () => ({ filters: { company, is_group: 0, root_type: ['in', ['Expense', 'Asset']] } }),
			}, l.account),
			net_amount: mk('.c-net', { fieldtype: 'Float', precision: 2, fieldname: 'net_amount' }, l.net_amount),
			iva_amount: mk('.c-iva', { fieldtype: 'Float', precision: 2, fieldname: 'iva_amount' }, l.iva_amount),
		};
	}

	add_line(d) {
		const i = (this.line_controls || []).length;
		const blank = { name: null, description: '', net_amount: 0, iva_amount: 0, account: '' };
		const $tb = this.$detail.find('.eai-lines-body');
		$tb.find('.eai-no-lines').remove();
		$tb.append(this.html_line(blank, i, d.can));
		this.make_line_controls(d, blank, i);
		$tb.find(`.eai-line[data-i="${i}"] .eai-line-del`).on('click', (e) => { $(e.currentTarget).closest('.eai-line').addClass('removed').hide(); this.mark_dirty(); });
		$tb.find(`.eai-line[data-i="${i}"] [data-lf]`).on('change', () => this.mark_dirty());
		this.mark_dirty();
		const c = this.line_controls[i].description;
		c && c.$input && c.$input.focus();
	}

	// A control's change event also fires when it is filled; only a value that
	// differs from what was loaded makes the document dirty.
	norm(v, type) {
		if (type === 'Float' || type === 'Currency') return String(Math.round(num(v) * 100));
		return v == null ? '' : String(v);
	}

	prime(ctrl, value, type) {
		ctrl._type = type;
		ctrl._orig = this.norm(value, type);
		ctrl.set_value(value == null ? '' : value);
	}

	changed(ctrl) {
		if (ctrl && ctrl._orig !== undefined && this.norm(ctrl.get_value(), ctrl._type) !== ctrl._orig) this.mark_dirty();
	}

	mark_dirty() {
		if (this.dirty) return;
		this.dirty = true;
		this.$detail.find('.eai-dirty-slot').html(`<span class="dirty"><i class="fa-solid fa-circle" style="font-size:7px"></i>${__('Unsaved')}</span>
			<button class="eai-btn sm eai-save">${__('Save')}</button>`);
		this.$detail.find('.eai-save').on('click', () => this.save());
	}

	collect() {
		const v = {};
		for (const [f, c] of Object.entries(this.controls)) v[f] = c._type === 'Float' ? num(c.get_value()) : c.get_value();
		this.$detail.find('[data-check]').each((i, el) => { v[$(el).attr('data-check')] = el.checked ? 1 : 0; });
		v.lines = [];
		(this.line_controls || []).forEach((lc, i) => {
			const $tr = this.$detail.find(`.eai-line[data-i="${i}"]`);
			if (!lc || $tr.hasClass('removed')) return;
			const row = { name: lc.name };
			for (const f of ['description', 'account']) if (lc[f]) row[f] = lc[f].get_value();
			for (const f of ['net_amount', 'iva_amount']) if (lc[f]) row[f] = num(lc[f].get_value());
			$tr.find('[data-lf]').each((j, el) => { row[$(el).attr('data-lf')] = el.checked ? 1 : 0; });
			v.lines.push(row);
		});
		return v;
	}

	async save() {
		if (!this.doc || this.busy) return false;
		this.busy = true;
		const $b = this.$detail.find('.eai-save').prop('disabled', true).html('<i class="fa-solid fa-circle-notch fa-spin"></i>');
		try {
			const doc = await api('save_review', { name: this.doc.name, values: this.collect(), modified: this.doc.modified });
			this.doc = doc;
			this.dirty = false;
			this.render_detail();
			this.refresh_list();
			return true;
		} catch (e) {
			$b.prop('disabled', false).text(__('Save'));
			this.reload_if_stale(e);
			return false;
		} finally { this.busy = false; }
	}

	reload_if_stale(e) {
		const exc = e && e.exc_type;
		if (exc === 'TimestampMismatchError') { this.dirty = false; this.load_doc(this.current, true); }
	}

	async save_notes(value) {
		const d = this.doc;
		if (!d || (value || '') === (d.notes || '')) return;
		const $s = this.$detail.find('.eai-notes-state').text(__('Saving…'));
		try {
			d.modified = await api('save_notes', { name: d.name, notes: value });
			d.notes = value;
			$s.html(`<i class="fa-solid fa-check eai-i-ok"></i>${__('Saved')}`);
		} catch (e) { $s.text(__('Not saved')); }
	}

	async approve(confirm_warnings) {
		const d = this.doc;
		if (!d || this.busy) return;
		if (this.dirty && !(await this.save())) return;
		const doc = this.doc;
		this.busy = true;
		const $b = this.$detail.find('.eai-approve').prop('disabled', true).html(`<i class="fa-solid fa-circle-notch fa-spin"></i>${__('Submitting…')}`);
		const notes = this.$detail.find('.eai-notes').val();
		try {
			const r = await api('approve', { name: doc.name, modified: doc.modified, notes, confirm_warnings: confirm_warnings ? 1 : 0 });
			if (r && r.confirm) {
				this.busy = false;
				$b.prop('disabled', false).html(`<i class="fa-solid fa-check"></i>${__('Approve & submit')}`);
				return this.confirm_duplicates(r.confirm);
			}
			frappe.show_alert({ message: __('Approved — {0} {1} submitted.', [__(r.doctype), r.name]), indicator: 'green' }, 6);
			this.busy = false;
			this.advance(doc.name);
		} catch (e) {
			this.busy = false;
			this.reload_if_stale(e);
			if (!(e && e.exc_type === 'TimestampMismatchError')) this.load_doc(doc.name, true);
		}
	}

	confirm_duplicates(items, go, label) {
		const dlg = new frappe.ui.Dialog({
			title: __('Possible duplicate'),
			fields: [{
				fieldtype: 'HTML', fieldname: 'm', options: `<div style="font-size:13px">
				<p>${__('This invoice looks like something already in the books:')}</p>
				<ul>${items.map(x => `<li>${esc(x.message)}</li>`).join('')}</ul>
				<p style="color:var(--text-muted)">${__('Approve only if you checked it is a different invoice.')}</p></div>`,
			}],
			primary_action_label: label || __('It is different — approve'),
			primary_action: () => { dlg.hide(); go ? go() : this.approve(true); },
			secondary_action_label: __('Cancel'),
			secondary_action: () => dlg.hide(),
		});
		dlg.show();
	}

	/** After approving, move to the next document in the queue. */
	advance(name) {
		const i = this.rows.findIndex(r => r.name === name);
		const leaves = !['approved', 'reported'].includes(this.view);
		const next = leaves ? (this.rows[i + 1] || this.rows[i - 1]) : null;
		if (next) { this.current = null; this.doc = null; this.select(next.name); } else this.load_doc(name, true);
		this.refresh_list();
	}

	/** The AI's draft in the Journal Entry form (created if needed), to edit and submit there. */
	async open_entry(confirm_warnings) {
		const d = this.doc;
		if (!d || this.busy) return;
		if (d.reference && d.reference.docstatus === 0) {
			window.open(`/app/${frappe.router.slug(d.reference.doctype)}/${encodeURIComponent(d.reference.name)}`, '_blank', 'noopener');
			frappe.show_alert({ message: __('Submitting {0} in its form closes this document.', [d.reference.name]), indicator: 'blue' }, 6);
			return;
		}
		if (this.dirty && !(await this.save())) return;
		// Open the tab inside the click so pop-up blockers allow it; point it at the entry when ready.
		const tab = window.open('about:blank', '_blank');
		this.busy = true;
		try {
			const r = await api('open_entry', { name: this.doc.name, modified: this.doc.modified,
				notes: this.$detail.find('.eai-notes').val(), confirm_warnings: confirm_warnings ? 1 : 0 });
			if (r && r.confirm) {
				tab && tab.close();
				this.busy = false;
				return this.confirm_duplicates(r.confirm, () => this.open_entry(true), __('It is different — open the entry'));
			}
			const url = `/app/${frappe.router.slug(r.doctype)}/${encodeURIComponent(r.name)}`;
			if (tab) tab.location.href = url; else window.open(url, '_blank');
			frappe.show_alert({ message: __('{0} is open in a new tab. Submitting it there closes this document.', [r.name]), indicator: 'blue' }, 7);
			this.load_doc(this.doc.name, true);
			this.refresh_list();
		} catch (e) {
			tab && tab.close();
			this.reload_if_stale(e);
		} finally { this.busy = false; }
	}

	async make_manual() {
		const d = this.doc;
		if (!d || this.busy) return;
		if (d.status === 'Manual' && d.reference) {
			window.open(`/app/${frappe.router.slug(d.reference.doctype)}/${encodeURIComponent(d.reference.name)}`, '_blank', 'noopener');
			return;
		}
		if (this.dirty && !(await this.save())) return;
		// Open the tab inside the click so pop-up blockers allow it; point it at the entry when ready.
		const tab = window.open('about:blank', '_blank');
		this.busy = true;
		try {
			const r = await api('make_manual', { name: this.doc.name, modified: this.doc.modified, notes: this.$detail.find('.eai-notes').val() });
			const url = `/app/${frappe.router.slug(r.doctype)}/${encodeURIComponent(r.name)}`;
			if (tab) tab.location.href = url; else window.open(url, '_blank');
			frappe.show_alert({ message: __('{0} is open in a new tab. Submitting it there closes this document.', [r.name]), indicator: 'blue' }, 7);
			this.load_doc(this.doc.name, true);
			this.refresh_list();
		} catch (e) {
			tab && tab.close();
			this.reload_if_stale(e);
		} finally { this.busy = false; }
	}

	read_again() {
		const d = this.doc;
		const msg = d.reference
			? __('The draft {0} will be deleted and the document read again from the file. Continue?', [d.reference.name])
			: __('Read {0} again from the file? Changes made here are replaced.', [d.name]);
		frappe.confirm(msg, async () => {
			try {
				await api('read_again', { name: d.name, modified: d.modified });
				frappe.show_alert({ message: __('Reading again…'), indicator: 'blue' });
				this.load_doc(d.name, true);
				this.refresh_list();
			} catch (e) { this.reload_if_stale(e); }
		});
	}

	delete_doc() {
		const d = this.doc;
		const extra = d.reference ? ' ' + __('The draft {0} is deleted too.', [d.reference.name]) : '';
		frappe.confirm(__('Delete {0} and its file?', [d.name]) + extra, async () => {
			try {
				await api('delete_document', { name: d.name });
				frappe.show_alert({ message: __('{0} deleted.', [d.name]), indicator: 'orange' });
				this.dirty = false;
				const i = this.rows.findIndex(r => r.name === d.name);
				const next = this.rows[i + 1] || this.rows[i - 1];
				this.current = null; this.doc = null;
				await this.refresh_list();
				if (next && next.name !== d.name) this.select(next.name); else this.render_detail();
			} catch (e) { /* message shown by frappe */ }
		});
	}

	async send_feedback(rating, reasons, note) {
		const d = this.doc;
		try {
			const doc = await api('set_feedback', { name: d.name, rating: rating || '', reasons: reasons || [], note: note || '' });
			const keep_dirty = this.dirty;
			if (keep_dirty) { d.modified = doc.modified; Object.assign(d, { feedback: doc.feedback, feedback_reasons: doc.feedback_reasons, feedback_note: doc.feedback_note, feedback_by: doc.feedback_by, feedback_on: doc.feedback_on }); this.$detail.find('.eai-fb').replaceWith(this.html_feedback(d)); return; }
			this.doc = doc;
			this.render_detail();
			frappe.show_alert({ message: rating === 'Bad' ? __('Thanks — reported. It shows in Insights.') : rating ? __('Marked as read correctly.') : __('Report withdrawn.'), indicator: 'green' });
			this.refresh_list();
		} catch (e) { /* shown */ }
	}

	// ---------------------------------------------------------------- insights
	async render_insights() {
		this.$top.html(`<h1>${__('Insights')}</h1><span class="eai-sub">${__('How well the AI reads, and where it needs help')}</span>
			<span class="eai-top-gap"></span>
			<div class="eai-seg">${[30, 90, 365].map(n => `<button data-days="${n}" class="${n === this.insight_days ? 'on' : ''}">${n === 365 ? __('1 year') : __('{0} days', [n])}</button>`).join('')}</div>
			<button class="eai-btn primary eai-upload"><i class="fa-solid fa-arrow-up-from-bracket"></i>${__('Upload invoices')}</button>`);
		this.$top.find('.eai-upload').on('click', () => this.pick_files());
		this.$top.find('[data-days]').on('click', (e) => { this.insight_days = +$(e.currentTarget).attr('data-days'); this.render_insights(); });
		this.$body.html(`<div class="eai-page-scroll"><div class="eai-page-inner"><div class="eai-card"><div class="eai-card-b">
			<div class="eai-skel" style="height:70px"></div></div></div></div></div>`);
		let s;
		try { s = await api('get_insights', { company: this.company, days: this.insight_days }); } catch (e) { return; }
		if (this.view !== 'insights') return;
		const pct = (a, b) => b ? Math.round(100 * a / b) : 0;
		const kpi = (label, value, sub) => `<div class="eai-kpi"><div class="l">${label}</div><div class="v">${value}</div><div class="s">${sub}</div></div>`;
		const hours = s.median_hours == null ? '—' : s.median_hours < 24 ? __('{0} h', [s.median_hours]) : __('{0} days', [Math.round(s.median_hours / 24 * 10) / 10]);
		const html = `
			<div class="eai-card eai-kpis">
				${kpi(__('Accounts right first time'), s.accuracy == null ? '—' : s.accuracy + '%', s.lines_total ? __('{0} of {1} lines kept the suggested account', [s.lines_kept, s.lines_total]) : __('No approved documents yet'))}
				${kpi(__('Approved without changes'), s.ai_booked ? pct(s.untouched, s.ai_booked) + '%' : '—', __('{0} of {1} approved; {2} booked by hand', [s.untouched, s.ai_booked, s.manual]))}
				${kpi(__('Upload to booking'), hours, __('Median, {0} documents', [s.submitted]))}
				${kpi(__('Reading cost'), s.cost_total == null ? '—' : 'US$ ' + s.cost_total.toFixed(2), s.cost_each == null ? '' : __('≈ US$ {0} a document · {1} documents', [s.cost_each.toFixed(3), s.documents]))}
			</div>
			<div class="eai-two">
				<div class="eai-card"><div class="eai-card-h"><h3>${__('Documents per week')}</h3>
					<span class="aside"><div class="eai-seg"><button class="on" data-chart="bars">${__('Chart')}</button><button data-chart="table">${__('Table')}</button></div></span></div>
					<div class="eai-card-b eai-weeks">${this.html_weeks(s.weeks)}</div></div>
				<div class="eai-card"><div class="eai-card-h"><h3>${__('What went wrong')}</h3><span class="aside">${__('{0} reported · {1} marked correct', [s.bad, s.good])}</span></div>
					<div class="eai-card-b">${this.html_reasons(s.reasons)}</div></div>
			</div>
			<div class="eai-two">
				<div class="eai-card"><div class="eai-card-h"><h3>${__('Reported results')}</h3><span class="aside">${__('Fix the cause: a rule, the supplier, or read again')}</span></div>
					<div class="eai-card-b" style="padding:10px 0 0">${this.html_reports(s.reports)}</div></div>
				<div class="eai-card"><div class="eai-card-h"><h3>${__('Where the account came from')}</h3></div>
					<div class="eai-card-b" style="padding:10px 0 0">${this.html_sources(s.sources)}</div>
					<div class="eai-card-h"><h3>${__('Suppliers corrected most')}</h3><span class="aside">${__('A rule fixes them for good')}</span></div>
					<div class="eai-card-b" style="padding:10px 0 0">${this.html_corrected(s.corrected_suppliers)}</div></div>
			</div>`;
		this.$body.find('.eai-page-inner').html(html);
		const $w = this.$body.find('.eai-weeks');
		this.$body.find('[data-chart]').on('click', (e) => {
			const mode = $(e.currentTarget).attr('data-chart');
			this.$body.find('[data-chart]').removeClass('on'); $(e.currentTarget).addClass('on');
			$w.html(mode === 'table' ? this.html_weeks_table(s.weeks) : this.html_weeks(s.weeks));
		});
		this.$body.find('[data-open]').on('click', (e) => {
			e.preventDefault();
			this.view = 'reported'; localStorage.setItem('eai_view', this.view);
			this.current = $(e.currentTarget).attr('data-open'); this.doc = null;
			this.render_view();
		});
		this.$body.find('[data-rule-for]').on('click', (e) => { this.rule_prefill = $(e.currentTarget).attr('data-rule-for'); this.set_view('rules'); });
	}

	series() {
		return [
			{ key: 'asis', label: __('Approved as read'), color: 'var(--eai-s1)' },
			{ key: 'corrected', label: __('Approved after changes'), color: 'var(--eai-s2)' },
			{ key: 'manual', label: __('Booked by hand'), color: 'var(--eai-s3)' },
			{ key: 'open', label: __('Not booked yet'), color: 'var(--eai-s4)' },
		];
	}

	html_weeks(weeks) {
		if (!weeks.length) return `<div class="eai-empty-note">${__('No documents in this period.')}</div>`;
		const S = this.series();
		const tot = (w) => S.reduce((a, s) => a + (w[s.key] || 0), 0);
		const max = Math.max(1, ...weeks.map(tot));
		const step = Math.max(1, Math.ceil(max / 3));
		const top = step * 3;
		const sums = Object.fromEntries(S.map(s => [s.key, weeks.reduce((a, w) => a + (w[s.key] || 0), 0)]));
		return `<div class="eai-legend">${S.map(s => `<span><i style="background:${s.color}"></i>${esc(s.label)} <b>${sums[s.key]}</b></span>`).join('')}</div>
			<div class="eai-chart">
				<div class="eai-chart-grid">${[3, 2, 1, 0].map(k => `<div><span>${k * step}</span></div>`).join('')}</div>
				${weeks.map(w => `<div class="eai-bar-col" tabindex="0" aria-label="${esc(w.label)}: ${tot(w)}">
					<div class="eai-bar-stack">${S.filter(s => w[s.key]).map(s => `<i style="background:${s.color};height:${(w[s.key] / top) * 100}%"></i>`).join('')}</div>
					<div class="eai-bar-x">${esc(w.label)}</div>
					<div class="eai-tip"><div style="font-weight:600;margin-bottom:4px">${esc(w.label)} · ${tot(w)}</div>
						${S.map(s => `<div><i style="background:${s.color}"></i>${esc(s.label)}<b>${w[s.key] || 0}</b></div>`).join('')}</div>
				</div>`).join('')}
			</div>`;
	}

	html_weeks_table(weeks) {
		const S = this.series();
		return `<table class="eai-table"><thead><tr><th>${__('Week')}</th>${S.map(s => `<th class="num">${esc(s.label)}</th>`).join('')}</tr></thead>
			<tbody>${weeks.map(w => `<tr><td>${esc(w.label)}</td>${S.map(s => `<td class="num">${w[s.key] || 0}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
	}

	html_reasons(reasons) {
		if (!reasons.length) return `<div class="eai-empty-note">${__('Nothing reported. Use “Report a bad result” on a document when the AI gets something wrong.')}</div>`;
		const max = Math.max(...reasons.map(r => r[1]));
		return `<div class="eai-hbars">${reasons.map(([r, n]) => `<div class="eai-hbar"><span class="lbl" title="${esc(__(r))}">${esc(__(r))}</span>
			<span><span class="t" style="display:block;width:${Math.max(2, n / max * 100)}%"></span></span><span class="n">${n}</span></div>`).join('')}</div>`;
	}

	html_reports(reports) {
		if (!reports.length) return `<div class="eai-empty-note" style="padding:0 16px 16px">${__('No bad results reported in this period.')}</div>`;
		return `<table class="eai-table"><thead><tr><th>${__('Document')}</th><th>${__('What was wrong')}</th><th>${__('By')}</th><th></th></tr></thead><tbody>
			${reports.map(r => `<tr><td><a href="#" data-open="${esc(r.name)}">${esc(r.supplier || r.supplier_name_read || r.name)}</a>
				<div class="eai-empty-note" style="padding:0">${esc(r.invoice_no || r.name)}</div></td>
				<td>${esc((r.feedback_reasons || '').split('\n').filter(Boolean).map(x => __(x)).join(', '))}
					${r.feedback_note ? `<div class="eai-empty-note" style="padding:0">${esc(r.feedback_note).slice(0, 140)}</div>` : ''}</td>
				<td style="white-space:nowrap">${esc(frappe.user.full_name(r.feedback_by))}<div class="eai-empty-note" style="padding:0">${esc(when(r.feedback_on))}</div></td>
				<td>${r.supplier ? `<button class="eai-btn sm" data-rule-for="${esc(r.supplier)}" title="${__('Always book this supplier to one account')}">${__('Add rule')}</button>` : ''}</td></tr>`).join('')}
			</tbody></table>`;
	}

	html_sources(sources) {
		if (!sources.length) return `<div class="eai-empty-note" style="padding:0 16px 16px">${__('Shown once documents are approved.')}</div>`;
		const label = { Rule: __('Account rule'), History: __('Supplier history'), AI: __('AI choice'), Manual: __('Typed by a person') };
		return `<table class="eai-table"><thead><tr><th>${__('Source')}</th><th class="num">${__('Lines')}</th><th class="num">${__('Kept')}</th></tr></thead><tbody>
			${sources.map(s => `<tr><td>${esc(label[s.source] || s.source)}</td><td class="num">${s.total}</td>
				<td class="num">${s.total ? Math.round(100 * s.kept / s.total) + '%' : '—'}</td></tr>`).join('')}</tbody></table>`;
	}

	html_corrected(rows) {
		if (!rows.length) return `<div class="eai-empty-note" style="padding:0 16px 16px">${__('No supplier needed corrections.')}</div>`;
		return `<table class="eai-table"><tbody>${rows.map(([sup, n]) => `<tr><td>${esc(sup)}</td>
			<td class="num">${__('{0} corrected', [n])}</td><td style="width:1%"><button class="eai-btn sm" data-rule-for="${esc(sup)}">${__('Add rule')}</button></td></tr>`).join('')}</tbody></table>`;
	}

	// ---------------------------------------------------------------- rules
	async render_rules() {
		this.$top.html(`<h1>${__('Account rules')}</h1><span class="eai-sub">${__('Always book a supplier, or a word on its lines, to one account — before the AI is asked')}</span>
			<span class="eai-top-gap"></span>
			<button class="eai-btn primary eai-upload"><i class="fa-solid fa-arrow-up-from-bracket"></i>${__('Upload invoices')}</button>`);
		this.$top.find('.eai-upload').on('click', () => this.pick_files());
		this.$body.html(`<div class="eai-page-scroll"><div class="eai-page-inner">
			<div class="eai-card"><div class="eai-card-h"><h3>${__('New rule')}</h3></div><div class="eai-card-b">
				<div class="eai-rule-add">
					<div class="eai-f" data-f="supplier"><label>${__('Supplier')}</label><div class="c"></div></div>
					<div class="eai-f" data-f="keyword"><label>${__('Only lines with the word (optional)')}</label><div class="c"></div></div>
					<div class="eai-f" data-f="account"><label>${__('Account')}</label><div class="c"></div></div>
					<label class="eai-check" style="height:32px"><input type="checkbox" class="eai-rule-wh">${__('Withholding')}</label>
					<button class="eai-btn primary eai-rule-save"><i class="fa-solid fa-plus"></i>${__('Add')}</button>
				</div></div></div>
			<div class="eai-card"><div class="eai-card-b eai-rules-list" style="padding:0"><div class="eai-skel" style="height:120px;margin:16px"></div></div></div>
		</div></div>`);
		const company = this.company;
		const mk = (f, df) => frappe.ui.form.make_control({ parent: this.$body.find(`.eai-f[data-f="${f}"] .c`), render_input: true, only_input: true, df: Object.assign({ fieldname: f }, df) });
		const c = {
			supplier: mk('supplier', { fieldtype: 'Link', options: 'Supplier' }),
			keyword: mk('keyword', { fieldtype: 'Data', placeholder: __('e.g. combustivel') }),
			account: mk('account', { fieldtype: 'Link', options: 'Account', get_query: () => ({ filters: { company, is_group: 0, root_type: ['in', ['Expense', 'Asset']] } }) }),
		};
		if (this.rule_prefill) { c.supplier.set_value(this.rule_prefill); this.rule_prefill = null; }
		this.$body.find('.eai-rule-save').on('click', async () => {
			const supplier = c.supplier.get_value(), account = c.account.get_value();
			if (!supplier || !account) { frappe.show_alert({ message: __('Choose the supplier and the account.'), indicator: 'orange' }); return; }
			try {
				await api('add_rule', { company, supplier, account, keyword: c.keyword.get_value(), subject_to_withholding: this.$body.find('.eai-rule-wh').prop('checked') ? 1 : 0 });
				frappe.show_alert({ message: __('Rule added.'), indicator: 'green' });
				c.supplier.set_value(''); c.keyword.set_value(''); c.account.set_value('');
				this.load_rules();
			} catch (e) { /* shown */ }
		});
		this.load_rules();
	}

	async load_rules() {
		let rows;
		try { rows = await api('get_rules', { company: this.company }); } catch (e) { return; }
		if (this.view !== 'rules') return;
		const $l = this.$body.find('.eai-rules-list');
		if (!rows.length) { $l.html(`<div class="eai-empty-note" style="padding:20px 16px">${__('No rules yet. Tick “Remember” on a line, or add one above.')}</div>`); return; }
		$l.html(`<table class="eai-table"><thead><tr><th>${__('Supplier')}</th><th>${__('Word on the line')}</th><th>${__('Account')}</th>
			<th class="num">${__('Used')}</th><th>${__('Withholding')}</th><th>${__('On')}</th><th></th></tr></thead><tbody>
			${rows.map(r => `<tr data-rule="${esc(r.name)}"><td>${esc(r.supplier)}</td><td>${esc(r.keyword || '—')}</td><td>${esc(short_acc(r.account))}</td>
				<td class="num">${r.times_used || 0}</td><td>${r.subject_to_withholding ? __('Yes') : ''}</td>
				<td><label class="eai-switch" title="${__('Enabled')}"><input type="checkbox" ${r.enabled ? 'checked' : ''}><span></span></label></td>
				<td style="width:1%"><button class="eai-btn sm icon ghost danger eai-rule-del" title="${__('Delete rule')}"><i class="fa-solid fa-trash-can"></i></button></td></tr>`).join('')}
			</tbody></table>`);
		$l.find('.eai-switch input').on('change', async (e) => {
			const name = $(e.target).closest('tr').attr('data-rule');
			try { await api('set_rule', { name, enabled: e.target.checked ? 1 : 0 }); } catch (err) { e.target.checked = !e.target.checked; }
		});
		$l.find('.eai-rule-del').on('click', (e) => {
			const name = $(e.currentTarget).closest('tr').attr('data-rule');
			frappe.confirm(__('Delete this rule?'), async () => { try { await api('set_rule', { name, delete: 1 }); this.load_rules(); } catch (err) { /* shown */ } });
		});
	}
}
