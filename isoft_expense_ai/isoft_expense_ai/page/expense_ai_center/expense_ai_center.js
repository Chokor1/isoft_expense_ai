// Expense AI — the accountant's inbox for supplier invoices read by AI.
// Drop files anywhere; check what the AI read beside the document; approve
// (create + submit the Journal Entry), book it by hand, or delete it.

const EAI = 'isoft_expense_ai.center.';
const ROUTE = 'expense-ai-center';
const UPLOAD_EXT = ['pdf', 'jpg', 'jpeg', 'png', 'webp'];
const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'];
const FILE_ACCEPT = '.pdf,application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif,.jpg,.jpeg,.png,.webp,.heic,.heif';
const UNCLEAR = 'The photo is not clear enough';

const STATUS = {
	'Queued': { label: __('Waiting'), tone: 'muted', icon: 'fa-clock' },
	'Reading': { label: __('Reading'), tone: 'info', icon: 'fa-circle-notch fa-spin' },
	'Needs Review': { label: __('Check', null, 'Expense AI'), tone: 'warn', icon: 'fa-eye' },
	'Ready': { label: __('Ready', null, 'Expense AI'), tone: 'brand', icon: 'fa-circle-check' },
	'Draft Created': { label: __('Draft ready'), tone: 'brand', icon: 'fa-file-lines' },
	'Manual': { label: __('By hand'), tone: 'violet', icon: 'fa-pen' },
	'Submitted': { label: __('Approved'), tone: 'ok', icon: 'fa-check' },
	'Failed': { label: __("Couldn't read"), tone: 'bad', icon: 'fa-triangle-exclamation' },
	'Duplicate': { label: __('Duplicate', null, 'Expense AI'), tone: 'bad', icon: 'fa-clone' },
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
/** US$ with as many decimals as small amounts need. */
function usd(v) {
	v = num(v);
	if (!v) return 'US$ 0';
	const d = v >= 100 ? 0 : v >= 1 ? 2 : v >= 0.01 ? 3 : 4;
	return 'US$ ' + format_number(v, null, d);
}
/** 945320 -> 945 k, 1250000 -> 1,3 M */
function tokens(n) {
	n = num(n);
	if (n >= 1e6) return format_number(n / 1e6, null, 1) + ' M';
	if (n >= 1e4) return format_number(Math.round(n / 1e3), null, 0) + ' k';
	return format_number(n, null, 0);
}
function when(v) { return v ? frappe.datetime.comment_when(v) : ''; }
function fdate(v) { return v ? frappe.datetime.str_to_user(v) : ''; }
function short_acc(a) { return (a || '').replace(/ - [A-Z0-9]{1,8}$/, ''); }
/** An exchange rate with only the decimals it needs (912, 1 185,5), never more than 4. */
function fmt_rate(v) {
	v = num(v);
	let d = 0;
	while (d < 4 && Math.abs(v * 10 ** d - Math.round(v * 10 ** d)) > 1e-6) d++;
	return format_number(v, null, d);
}
/** Phones and tablets open their own camera app; computers use the webcam in the page. */
function uses_native_camera() { return window.matchMedia('(pointer: coarse)').matches && !window.matchMedia('(any-pointer: fine)').matches; }
function is_phone() { return window.matchMedia('(max-width: 760px)').matches; }

// ---------------------------------------------------------------- photo check
// A photo is read only if it is sharp, lit and big enough; otherwise the person
// takes it again. Sharpness = spread of the Laplacian in the busiest 64 px tiles
// (the text) minus the flattest tiles (paper noise), on a 1000 px copy. Measured
// on 40 ITEC scans: sharp ≥ 715 even darkened with noise; 1 px blur ≤ 189; 2 px ≤ 23.
const PHOTO = { min_side: 700, sharp: 80, dark: 70, flat: 8, max_side: 2400, quality: 0.85 };

function load_image(file) {
	return new Promise((resolve, reject) => {
		const url = URL.createObjectURL(file);
		const img = new Image();
		img.onload = () => resolve({ img, url });
		img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('not an image')); };
		img.src = url;
	});
}

function photo_quality(img) {
	const w0 = img.naturalWidth, h0 = img.naturalHeight;
	const s = Math.min(1, 1000 / Math.max(w0, h0));
	const w = Math.max(1, Math.round(w0 * s)), h = Math.max(1, Math.round(h0 * s));
	const c = document.createElement('canvas');
	c.width = w; c.height = h;
	const ctx = c.getContext('2d', { willReadFrequently: true });
	ctx.drawImage(img, 0, 0, w, h);
	const px = ctx.getImageData(0, 0, w, h).data;
	const g = new Float32Array(w * h);
	let sum = 0, sum2 = 0;
	for (let i = 0, j = 0; i < g.length; i++, j += 4) {
		const v = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2];
		g[i] = v; sum += v; sum2 += v * v;
	}
	const mean = sum / g.length, std = Math.sqrt(Math.max(0, sum2 / g.length - mean * mean));
	const T = 64, tiles = [];
	for (let ty = 1; ty + T < h - 1; ty += T) {
		for (let tx = 1; tx + T < w - 1; tx += T) {
			let a = 0, b = 0;
			for (let y = ty; y < ty + T; y++) {
				const r = y * w;
				for (let x = tx; x < tx + T; x++) {
					const i = r + x;
					const l = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w];
					a += l; b += l * l;
				}
			}
			const n = T * T;
			tiles.push(b / n - (a / n) * (a / n));
		}
	}
	tiles.sort((x, y) => x - y);
	const pct = (p) => tiles.length ? tiles[Math.min(tiles.length - 1, Math.floor(p * (tiles.length - 1)))] : 0;
	const sharpness = Math.round(pct(0.9) - pct(0.1));
	const problems = [];
	if (Math.min(w0, h0) < PHOTO.min_side) problems.push(__('it is too small ({0} × {1} pixels)', [w0, h0]));
	if (mean < PHOTO.dark) problems.push(__('it is too dark'));
	if (std < PHOTO.flat) problems.push(__('almost nothing is visible on it'));
	else if (sharpness < PHOTO.sharp) problems.push(__('it is blurred'));
	return { ok: !problems.length, problems, sharpness, mean: Math.round(mean) };
}

/** The photo as a JPEG of at most 2400 px, upright (EXIF orientation applied). */
function compress_photo(img, name) {
	const w0 = img.naturalWidth, h0 = img.naturalHeight;
	const s = Math.min(1, PHOTO.max_side / Math.max(w0, h0));
	const c = document.createElement('canvas');
	c.width = Math.round(w0 * s); c.height = Math.round(h0 * s);
	c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
	return new Promise((resolve) => c.toBlob((blob) => resolve(blob
		? new File([blob], name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }) : null), 'image/jpeg', PHOTO.quality));
}

function photo_name() {
	const d = new Date(), p = (n) => String(n).padStart(2, '0');
	return `photo-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.jpg`;
}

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
		this.busy = false;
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
					<button class="eai-nav-link" data-view="usage" data-title="${__('AI usage')}">
						<span class="eai-nav-icon"><i class="fa-solid fa-coins eai-i-warn"></i></span>
						<span class="eai-nav-label">${__('AI usage')}</span>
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
						<span class="eai-nav-label">${__('Collapse', null, 'Expense AI')}</span>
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
			<div class="eai-sb-backdrop"></div>
			<div class="eai-drop"><div class="eai-drop-card"><i class="fa-solid fa-file-arrow-up"></i>
				<b>${__('Drop to read')}</b><span>${__('PDF or photo of a supplier invoice; several at once is fine')}</span></div></div>
			<input type="file" class="eai-file" multiple accept="${FILE_ACCEPT}" hidden>
			<input type="file" class="eai-camera" accept="image/*" capture="environment" hidden>
			<div class="eai-add-backdrop"></div>
			<div class="eai-add-menu" role="menu" aria-label="${__('Add an invoice')}">
				<div class="eai-add-title">${__('Add an invoice')}</div>
				${this.html_add_options('menuitem')}
				<div class="eai-add-foot">${__('Or drop files anywhere on this page, or paste with Ctrl+V.')}</div>
				<button class="eai-btn eai-add-cancel">${__('Cancel')}</button>
			</div>
		</div>`).appendTo($(this.wrapper).find('.layout-main-section'));
		this.$top = this.$root.find('.eai-top');
		this.$body = this.$root.find('.eai-body');
		this.apply_collapsed(localStorage.getItem('eai_sb_collapsed') === '1');
	}

	bind_global() {
		const me = this;
		this.$root.on('click', '.eai-nav-link[data-view]', function () { me.toggle_menu(false); me.set_view($(this).attr('data-view')); });
		this.$root.on('click', '.eai-nav-link[data-go]', function () { me.toggle_menu(false); frappe.set_route($(this).attr('data-go')); });
		this.$root.on('click', '.eai-menu-btn', () => this.toggle_menu(true));
		this.$root.on('click', '.eai-sb-backdrop', () => this.toggle_menu(false));
		this.$root.on('click', '.eai-add', (e) => { e.stopPropagation(); this.toggle_add(e.currentTarget); });
		this.$root.on('click', '.eai-add-backdrop, .eai-add-cancel', () => this.toggle_add(null));
		this.$root.on('click', '[data-add]', (e) => {
			const act = $(e.currentTarget).attr('data-add');
			this.toggle_add(null);
			if (act === 'file') this.pick_files();
			if (act === 'camera') this.take_photo();
		});
		this.$root.on('keydown', '.eai-add-menu', (e) => {
			const $items = this.$root.find('.eai-add-menu [data-add]:not(:disabled)');
			const i = $items.index(document.activeElement);
			if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.toggle_add(null, true); }
			if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
				e.preventDefault();
				$items.eq((i + (e.key === 'ArrowDown' ? 1 : -1) + $items.length) % $items.length).trigger('focus');
			}
		});
		$(document).on('click.eaiadd', (e) => {
			if (!$(e.target).closest('.eai-add-menu, .eai-add').length) this.toggle_add(null);
		});
		this.$root.find('.eai-camera').on('change', (e) => {
			const f = e.target.files && e.target.files[0];
			e.target.value = '';
			if (f) this.upload_files([f], true);
		});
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
			if (this.current && !this.busy) this.load_doc(this.current, true);
		});
	}

	close_doc() {
		this.current = null;
		this.doc = null;
		this.$list && this.$list.find('.eai-row').removeClass('selected');
		this.render_detail();
	}

	/** Phone: the sidebar slides in over the page. */
	toggle_menu(on) { $('body').toggleClass('eai-sb-open', !!on); }

	/** The one Upload button at the right of every top bar; it opens the add menu. */
	html_add_buttons() {
		return `<button class="eai-btn primary eai-add" aria-haspopup="menu" aria-expanded="false">
			<i class="fa-solid fa-plus"></i><span class="lbl">${__('Upload', null, 'Expense AI')}</span><i class="fa-solid fa-chevron-down eai-add-caret"></i></button>`;
	}

	/** The two ways in: a file (PDF or image) or the camera. Used by the menu and the empty page. */
	html_add_options(role) {
		const r = role ? ` role="${role}"` : '';
		return `<button class="eai-add-opt" data-add="file"${r}>
				<span class="eai-add-ic file"><i class="fa-solid fa-file-arrow-up"></i></span>
				<span class="eai-add-txt"><b>${__('Upload file', null, 'Expense AI')}</b><small>${__('PDF or image, several at once')}</small></span></button>
			<button class="eai-add-opt" data-add="camera"${r}>
				<span class="eai-add-ic cam"><i class="fa-solid fa-camera"></i></span>
				<span class="eai-add-txt"><b>${__('Take photo')}</b><small class="eai-cam-note">${__('Use the camera')}</small></span></button>`;
	}

	/** Open the add menu under the button (a sheet from the bottom on a phone), or close it. */
	toggle_add(btn, refocus) {
		const $m = this.$root.find('.eai-add-menu');
		const was = this.add_btn;
		if (!btn || (was === btn && $m.hasClass('open'))) {
			$m.removeClass('open'); $('body').removeClass('eai-add-open');
			this.$root.find('.eai-add').attr('aria-expanded', 'false');
			this.add_btn = null;
			if (refocus && was) was.focus();
			return;
		}
		this.add_btn = btn;
		this.$root.find('.eai-add').attr('aria-expanded', 'false');
		$(btn).attr('aria-expanded', 'true');
		if (!is_phone()) {
			const r = btn.getBoundingClientRect();
			$m.css({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right), left: 'auto', bottom: 'auto' });
		} else {
			$m.css({ top: '', right: '', left: '', bottom: '' });
		}
		$m.addClass('open'); $('body').toggleClass('eai-add-open', is_phone());
		this.check_camera();
		setTimeout(() => $m.find('[data-add]:not(:disabled)').first().trigger('focus'), 30);
	}

	/** On a computer, say so up front when there is no camera to take a photo with. */
	async check_camera() {
		if (uses_native_camera()) return;
		const $opt = this.$root.find('[data-add="camera"]');
		let has = false;
		try {
			has = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
				&& (await navigator.mediaDevices.enumerateDevices()).some(d => d.kind === 'videoinput');
		} catch (e) { has = false; }
		$opt.prop('disabled', !has).toggleClass('off', !has)
			.find('.eai-cam-note').text(has ? __('Use the camera') : __('No camera on this computer: use your phone'));
	}

	html_menu_button() {
		return `<button class="eai-btn icon ghost eai-menu-btn" title="${__('Menu')}" aria-label="${__('Menu')}"><i class="fa-solid fa-bars"></i></button>`;
	}

	/** Phone or tablet: the device's own camera app. Computer: the webcam inside the page. */
	take_photo(retake_of) {
		this.retake_of = retake_of || null;
		if (uses_native_camera() || !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
			this.$root.find('.eai-camera').trigger('click');
		} else {
			this.open_webcam();
		}
	}

	async open_webcam() {
		let stream;
		try {
			stream = await navigator.mediaDevices.getUserMedia({ audio: false,
				video: { facingMode: 'environment', width: { ideal: 3840 }, height: { ideal: 2160 } } });
		} catch (e) {
			this.retake_of = null;
			const blocked = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
			frappe.msgprint({ title: __('Camera', null, 'Expense AI'), indicator: 'orange', message: blocked
				? __('The browser blocked the camera. Allow it from the camera icon in the address bar, or use Upload file.')
				: __('No camera was found. Take the photo with your phone, or use Upload file.') });
			return;
		}
		const $cam = $(`<div class="eai-cam" role="dialog" aria-modal="true" aria-label="${__('Take photo')}">
			<video playsinline muted autoplay></video>
			<div class="eai-cam-guide">${__('Fit the whole invoice in the frame, in good light')}</div>
			<div class="eai-cam-bar">
				<button class="eai-btn eai-cam-cancel">${__('Cancel')}</button>
				<button class="eai-cam-shot" aria-label="${__('Take photo')}" title="${__('Take photo')} (Space)"><span></span></button>
				<span class="eai-cam-res"></span>
			</div></div>`).appendTo(this.$root);
		const video = $cam.find('video')[0];
		video.srcObject = stream;
		const close = () => {
			this.cam_close = null;
			stream.getTracks().forEach(t => t.stop());
			$(document).off('keydown.eaicam');
			$cam.remove();
		};
		this.cam_close = close;
		video.onloadedmetadata = () => $cam.find('.eai-cam-res').text(`${video.videoWidth} × ${video.videoHeight}`);
		const shoot = () => {
			if (!video.videoWidth) return;
			const c = document.createElement('canvas');
			c.width = video.videoWidth; c.height = video.videoHeight;
			c.getContext('2d').drawImage(video, 0, 0);
			close();
			c.toBlob((blob) => {
				if (blob) this.upload_files([new File([blob], photo_name(), { type: 'image/jpeg' })], true);
			}, 'image/jpeg', 0.92);
		};
		$cam.find('.eai-cam-shot').on('click', shoot).trigger('focus');
		$cam.find('.eai-cam-cancel').on('click', () => { this.retake_of = null; close(); });
		$(document).on('keydown.eaicam', (e) => {
			if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); this.retake_of = null; close(); }
			if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); shoot(); }
		});
	}

	is_here() { return (frappe.get_route_str() || '').split('/')[0] === ROUTE; }

	sync_chrome() {
		const here = this.is_here();
		$('body').toggleClass('eai-page', here);
		if (here) this.apply_collapsed(localStorage.getItem('eai_sb_collapsed') === '1');
		else {
			$('body').removeClass('eai-sb-collapsed eai-doc-open eai-sb-open eai-add-open');
			this.toggle_add && this.$root && this.toggle_add(null);
			this.cam_close && this.cam_close();
		}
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
		$t.find('.eai-nav-label').text(on ? __('Expand', null, 'Expense AI') : __('Collapse', null, 'Expense AI'));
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
		if (this.view === 'usage') return this.render_usage();
		const v = VIEWS.find(x => x.key === this.view) || VIEWS[0];
		this.$top.html(`
			${this.html_menu_button()}<h1>${esc(v.title)}</h1><span class="eai-sub eai-view-sub">${esc(v.sub)}</span>
			<span class="eai-top-gap"></span>
			<label class="eai-search"><i class="fa-solid fa-magnifying-glass"></i>
				<input type="search" placeholder="${__('Supplier, invoice no., NIF, notes')}" value="${esc(this.search)}" aria-label="${__('Search')}">
				<kbd>/</kbd></label>
			<button class="eai-btn icon ghost eai-refresh" title="${__('Refresh')}"><i class="fa-solid fa-rotate-right"></i></button>
			${this.html_add_buttons()}`);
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
				<div class="eai-row-right">${u.error ? `<span class="eai-pill bad"><i class="fa-solid fa-xmark"></i>${__('Failed', null, 'Expense AI')}</span>`
					: `<span class="eai-pill info"><i class="fa-solid fa-arrow-up"></i>${__('Uploading')}</span>`}</div>
				<div class="eai-row-meta">${esc(u.error || (Math.round(u.file.size / 1024) + ' KB'))}</div>
				<div class="eai-progress"><i style="width:${u.pct || 0}%"></i></div>
			</div>`).join('');
		if (!this.rows.length && !ups) {
			const filtered = this.search;
			this.$list.html(`<div class="eai-list-empty"><i class="fa-solid ${filtered ? 'fa-magnifying-glass' : 'fa-inbox'}"></i>
				${filtered ? __('Nothing matches “{0}”.', [esc(this.search)]) : this.view === 'inbox'
					? __('Nothing waiting. Upload a PDF or image, or take a photo of an invoice.') : __('Nothing here.')}
				${!filtered && this.view === 'inbox' ? `<div class="eai-list-empty-actions">${this.html_add_options()}</div>` : ''}</div>`);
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
			if (name && name === this.current && !this.busy) this.load_doc(name, true);
		}, 400);
	}

	// ---------------------------------------------------------------- upload
	async upload_files(files, from_camera) {
		files = Array.from(files || []);
		if (!files.length) return;
		if (['insights', 'rules', 'usage'].includes(this.view)) { this.view = 'inbox'; this.render_view(); }
		const max = (this.boot && this.boot.max_file_mb || 20) * 1024 * 1024;
		const rejected = [];
		for (let file of files) {
			const ext = (file.name.split('.').pop() || '').toLowerCase();
			const image = (file.type || '').startsWith('image/') || IMAGE_EXT.includes(ext);
			if (!image && !UPLOAD_EXT.includes(ext)) {
				frappe.show_alert({ message: __('{0}: only PDF files and images (JPG, PNG, WEBP, HEIC) can be read.', [esc(file.name)]), indicator: 'red' }, 6);
				continue;
			}
			if (image) {
				// Every image is checked before it is sent: a blurred, dark or tiny one is refused.
				const res = await this.checked_photo(file, from_camera);
				if (res.rejected) { rejected.push(res.rejected); continue; }
				file = res.file;
			}
			if (file.size > max) {
				frappe.show_alert({ message: __('{0} is larger than {1} MB.', [esc(file.name), this.boot.max_file_mb]), indicator: 'red' }, 6);
				continue;
			}
			const u = { id: frappe.utils.get_random(8), file, kind: image ? 'image' : 'pdf', pct: 0, replaces: image ? this.retake_of : null };
			if (image) this.retake_of = null;
			this.uploads.unshift(u);
			this.send_file(u);
		}
		this.render_list();
		if (rejected.length) this.photo_rejected(rejected, from_camera);
	}

	/** {file}: the image ready to send (upright, JPEG, at most 2400 px); {rejected}: why it cannot be read. */
	async checked_photo(file, from_camera) {
		let loaded;
		try { loaded = await load_image(file); } catch (e) {
			return { rejected: { name: file.name, problems: [__('this browser cannot open it (save it as JPG or PDF)')] } };
		}
		try {
			const q = photo_quality(loaded.img);
			if (!q.ok) return { rejected: Object.assign({ name: file.name }, q) };
			const name = from_camera || /^image\.(jpe?g|png)$/i.test(file.name) ? photo_name() : file.name;
			return { file: (await compress_photo(loaded.img, name)) || file };
		} finally {
			URL.revokeObjectURL(loaded.url);
		}
	}

	/** Refused images: a photo must be taken again; picked files can be replaced or photographed. */
	photo_rejected(list, from_camera) {
		const retake = this.retake_of;
		this.retake_of = null;
		const one = list.length === 1 ? list[0] : null;
		const tips = from_camera ? `<ul>
					<li>${__('Lay the invoice flat on a dark table, in good light, without shadows or flash glare.')}</li>
					<li>${__('Hold the camera straight above it, so the invoice fills the screen.')}</li>
					<li>${__('Tap the screen to focus and hold still while the photo is taken.')}</li>
				</ul>` : `<p>${__('Upload the PDF from the supplier, a sharper scan, or take a photo instead.')}</p>`;
		const rows = list.map(q => `<li><b>${esc(q.name)}</b>: ${esc(q.problems.join(` ${__('and')} `))}${q.sharpness != null && q.sharpness < PHOTO.sharp
			? ` <span class="text-muted small">· ${__('sharpness {0} (needs {1})', [q.sharpness, PHOTO.sharp])}</span>` : ''}</li>`).join('');
		const dlg = new frappe.ui.Dialog({
			title: from_camera ? __('Take the photo again') : (one ? __('This image cannot be read') : __('{0} images cannot be read', [list.length])),
			fields: [{ fieldtype: 'HTML', fieldname: 'm', options: `<div class="eai-retake">
				${from_camera && one ? `<p><b>${__('This photo cannot be read: {0}.', [esc(one.problems.join(` ${__('and')} `))])}</b></p>` : `<ul class="eai-retake-files">${rows}</ul>`}
				${tips}
				${from_camera && one && one.sharpness != null && one.sharpness < PHOTO.sharp ? `<p class="text-muted small">${esc(one.name)} · ${__('sharpness {0} (needs {1})', [one.sharpness, PHOTO.sharp])}</p>` : ''}</div>`,
			}],
			primary_action_label: from_camera ? __('Take photo again') : __('Choose another file'),
			primary_action: () => { dlg.hide(); from_camera ? this.take_photo(retake) : this.pick_files(); },
			secondary_action_label: from_camera ? __('Cancel') : __('Take photo'),
			secondary_action: () => { dlg.hide(); if (!from_camera) this.take_photo(); },
		});
		dlg.show();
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
			u.error = msg || __('Upload failed', null, 'Expense AI');
			this.render_list();
			setTimeout(() => { u.done = true; this.render_list(); }, 8000);
		};
		xhr.onload = async () => {
			let url;
			try { url = JSON.parse(xhr.responseText).message.file_url; } catch (e) { /* below */ }
			if (xhr.status !== 200 || !url) {
				let msg;
				try { msg = JSON.parse(JSON.parse(xhr.responseText)._server_messages)[0]; msg = JSON.parse(msg).message; } catch (e) { /* plain */ }
				return fail(frappe.utils.strip_html(msg || __('Upload failed', null, 'Expense AI')));
			}
			try {
				const name = await api('upload', { file_url: url, company: this.company });
				u.done = true;
				frappe.show_alert({ message: __('{0} uploaded — the AI is reading it.', [esc(u.file.name)]), indicator: 'blue' }, 4);
				if (u.replaces) {
					// The new photo replaces one the AI could not read.
					try { await api('delete_document', { name: u.replaces }); } catch (e) { /* kept; shown by frappe */ }
					if (this.current === u.replaces) { this.current = null; this.doc = null; }
				}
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
		this.render_detail();
	}

	render_detail_loading() {
		$('body').toggleClass('eai-doc-open', !!(this.current && this.is_here()));
		this.$detail.html(`<div class="eai-viewer"><div class="eai-viewer-bar"></div><div class="eai-viewer-stage"><div class="eai-skel" style="width:80%;height:70%"></div></div></div>
			<div class="eai-panel"><div class="eai-head"><div class="eai-skel" style="height:18px;width:60%"></div>
			<div class="eai-skel" style="height:11px;width:40%;margin-top:10px"></div></div>
			<div class="eai-section">${'<div class="eai-skel" style="height:30px;margin-bottom:10px"></div>'.repeat(4)}</div></div>`);
	}

	render_detail() {
		if (!this.$detail) return;
		const d = this.doc;
		$('body').toggleClass('eai-doc-open', !!(this.current && this.is_here()));
		if (!this.current || !d || d.name !== this.current) {
			if (!this.rows.length && this.view === 'inbox' && !this.search) {
				this.$detail.html(`<div class="eai-welcome"><div class="eai-welcome-card">
					<i class="fa-solid fa-file-arrow-up"></i>
					<h2>${__('Add supplier invoices')}</h2>
					<p>${__('Take a photo or upload the PDF. The AI reads it, finds the supplier, picks the expense accounts and prepares the journal entry. Nothing is booked until you approve it.')}</p>
					<div class="eai-welcome-actions">${this.html_add_options()}</div>
					<div class="eai-steps"><span><i class="fa-solid fa-camera"></i>${__('Photo or PDF')}</span><span><i class="fa-solid fa-eye"></i>${__('Check', null, 'Expense AI')}</span><span><i class="fa-solid fa-check"></i>${__('Approve')}</span></div>
				</div></div>`);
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
					? `<iframe title="${__('Invoice')}" src="${esc(d.file)}#view=FitH&toolbar=1"></iframe>
						<a class="eai-btn eai-pdf-open" href="${esc(d.file)}" target="_blank" rel="noopener"><i class="fa-solid fa-file-pdf"></i>${__('Open the PDF')}</a>`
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
							<button class="eai-btn sm icon ghost eai-close" title="${__('Close (Esc)')}" aria-label="${__('Close')}"><i class="fa-solid fa-xmark eai-dt"></i><i class="fa-solid fa-arrow-left eai-ph"></i></button>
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
				<i class="fa-solid fa-circle-check" style="color:var(--eai-ok)"></i><div><b style="color:var(--eai-ok)">${__('Booked', null, 'Expense AI')}</b>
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
		if (d.kind === 'image' && d.status !== 'Submitted' && (d.warnings || []).some(w => w.startsWith(UNCLEAR))) {
			out.push(`<div class="eai-alert warn"><i class="fa-solid fa-camera"></i><div><b>${__('The photo is not clear enough')}</b>
				${__('The AI could not read the main details. Take a new photo; this one is then deleted.')}
				<div style="margin-top:8px"><button class="eai-btn sm primary eai-retake-btn"><i class="fa-solid fa-camera"></i>${__('Take photo again')}</button></div></div></div>`);
		}
		if (d.status === 'Failed' && d.error) {
			out.push(`<div class="eai-alert bad"><i class="fa-solid fa-triangle-exclamation"></i><div><b>${__('The document could not be read')}</b>${esc(d.error_text || d.error)}</div></div>`);
		}
		if (d.reference && d.reference.edited && d.status !== 'Submitted') {
			out.push(`<div class="eai-alert info"><i class="fa-solid fa-pen"></i><div><b>${__('Edited in the form')}</b>
				${__('{0} was changed by hand, so the fields here are locked. Approve submits it as it is.', [esc(d.reference.name)])}${link(d.reference)}</div></div>`);
		}
		return out.join('');
	}

	/** Read only: what will be booked. Changes are made in the Journal Entry form. */
	html_body(d, cur, read_name) {
		const ask_no = this.needs_invoice_no(d);
		// Filtered on the stored English text; shown in the user's language.
		const shown = d.warnings_text || d.warnings || [];
		const checks = d.status === 'Submitted' ? [] : (d.warnings || []).map((w, i) => [w, shown[i] || w])
			.filter(([w]) => !w.startsWith(UNCLEAR) && !(ask_no && w.startsWith('The invoice number'))).map(([, t]) => t);
		const e = d.entry || {};
		const posting = e.posting_date || d.posting_date;
		const ref = d.invoice_no || (e.reference && e.reference !== d.name ? e.reference : '');
		return `
		${checks.length ? `<div class="eai-section tight">
			<ul class="eai-checks">${checks.map((w, i) => `<li ${i > 1 ? 'data-more hidden' : ''}><i class="fa-solid fa-circle-exclamation"></i><span>${esc(w)}</span></li>`).join('')}</ul>
			${checks.length > 2 ? `<button class="eai-toggle-more">${__('Show all {0} checks', [checks.length])}</button>` : ''}
		</div>` : ''}
		<div class="eai-section tight">
			${ask_no ? this.html_invoice_no(d) : ''}
			<dl class="eai-sum-dl">
				<dt>${__('Supplier')}</dt><dd>${d.supplier ? esc(d.supplier_label || d.supplier)
					: `<span class="warn">${d.paid_with ? __('None: paid with {0}', [esc(d.paid_with)]) : __('Not found')}</span>${read_name || d.supplier_nif ? ` <span class="sub">${__('read', null, 'Expense AI')}: ${esc(read_name || '')}${d.supplier_nif ? ' · NIF ' + esc(d.supplier_nif) : ''}</span>` : ''}`}</dd>
				${d.supplier_nif && d.supplier ? `<dt>NIF</dt><dd class="tnum">${esc(d.supplier_nif)}</dd>` : ''}
				<dt>${__('Reference')}</dt><dd class="tnum">${ref && !d.invoice_no_unclear ? esc(ref)
					: `<span class="warn">${d.invoice_no_unclear && d.invoice_no ? __('Not clear') : __('Not read')}</span>${ref ? ` <span class="sub">${__('read', null, 'Expense AI')}: ${esc(ref)}</span>` : ''}`}</dd>
				${d.source_document ? `<dt>${__('File')}</dt><dd>${__('Shared: split from {0}', [`<a href="#" data-select="${esc(d.source_document)}">${esc(d.source_document)}</a>`])}</dd>` : ''}
				<dt>${__('Invoice date')}</dt><dd>${d.invoice_date ? esc(fdate(d.invoice_date)) : '—'}</dd>
				<dt>${__('Posting date')}</dt><dd>${posting ? esc(fdate(posting)) : esc(this.boot.posting_date_from === 'Invoice date' ? __('The invoice date') : __('The day it is approved'))}</dd>
			</dl>
		</div>
		<div class="eai-section tight">
			<div class="eai-section-h"><h3>${d.reference && d.reference.docstatus === 1 ? __('Booked entry') : d.reference ? __('Draft entry') : __('Entry to be booked')}</h3>
				<span class="aside">${d.reference ? `<a data-newtab href="/app/${frappe.router.slug(d.reference.doctype)}/${encodeURIComponent(d.reference.name)}">${esc(d.reference.name)} <i class="fa-solid fa-arrow-up-right-from-square" style="font-size:10px"></i></a>` : ''}</span></div>
			${this.html_entry(e, d)}
		</div>`;
	}

	needs_invoice_no(d) {
		return !!(d.invoice_no_unclear || !d.invoice_no) && !d.reference && d.can && d.can.edit
			&& !['Submitted', 'Queued', 'Reading', 'Failed'].includes(d.status);
	}

	/** The AI could not read the invoice number clearly: the accountant types it. */
	html_invoice_no(d) {
		return `<div class="eai-rate eai-invno">
			<div class="eai-rate-q"><i class="fa-solid fa-hashtag"></i><div><b>${__('Type the invoice number')}</b>
				${d.invoice_no ? __('The AI was not sure of it (it read “{0}”).', [esc(d.invoice_no)]) : __('The AI could not read it.')}
				${__('Type it as printed on the document: it is checked against invoices already booked.')}</div></div>
			<div class="eai-rate-row">
				<input class="eai-rate-input eai-invno-input" type="text" autocomplete="off" spellcheck="false"
					aria-label="${__('Invoice number', null, 'Expense AI')}" placeholder="${__('e.g. FT FT2026/123')}" value="${esc(d.invoice_no || '')}">
				<button class="eai-btn sm primary eai-invno-ok">${__('Confirm')}</button>
			</div>
		</div>`;
	}

	html_rate(d, e) {
		const r = d.rate;
		if (!r) return '';
		const ask = (!r.confirmed && !d.reference) || this.rate_edit === d.name;
		if (!ask) {
			return `<div class="eai-rate-line"><i class="fa-solid fa-money-bill-transfer"></i>
				<span>${__('1 {0} = {1} {2}', [esc(r.currency), esc(fmt_rate(r.rate)), esc(r.company_currency)])}</span>
				${r.can_change ? `<button class="eai-link eai-rate-change">${__('Change', null, 'Expense AI')}</button>` : ''}</div>`;
		}
		const total = num(d.grand_total);
		return `<div class="eai-rate">
			<div class="eai-rate-q"><i class="fa-solid fa-money-bill-transfer"></i><div><b>${__('Invoice in {0}: confirm the exchange rate', [esc(r.currency)])}</b>
				${__('The entry is built in {0} once you confirm how many {0} were paid for 1 {1}.', [esc(r.company_currency), esc(r.currency)])}</div></div>
			<div class="eai-rate-row">
				<label for="eai-rate-in">1 ${esc(r.currency)} =</label>
				<input id="eai-rate-in" class="eai-rate-input" type="text" inputmode="decimal" autocomplete="off" value="${esc(fmt_rate(r.rate))}">
				<span>${esc(r.company_currency)}</span>
				<button class="eai-btn sm primary eai-rate-ok">${__('Confirm rate')}</button>
				${r.confirmed ? `<button class="eai-btn sm ghost eai-rate-cancel">${__('Cancel')}</button>` : ''}
			</div>
			<div class="eai-rate-hint" data-total="${total}" data-cur="${esc(r.company_currency)}">${r.rate
				? __('Suggested: the last rate used. Change it to the rate the bank applied.')
				: __('No earlier rate on file: type the rate the bank applied.')}</div>
		</div>`;
	}

	html_entry(e, d) {
		const rate = this.html_rate(d, e);
		if (e && e.needs_rate) return rate;
		if (!e || (!e.rows && !e.problem)) return rate + `<div class="eai-empty-note">${__('Shown once the document is read.')}</div>`;
		if (e.target && e.target !== 'Journal Entry' && !d.reference) {
			return `<div class="eai-empty-note">${__('A {0} will be created from these lines.', [__(e.target)])}</div>`;
		}
		const cur = d.company_currency;
		const diff = Math.abs(num(e.debit) - num(e.credit)) > 0.009;
		const rows = (e.rows || []).map(r => `<tr>
			<td><span class="acc ${r.account ? '' : 'missing'}">${r.account ? esc(short_acc(r.account)) : __('Account to choose')}</span>
				${r.party && !(r.account || '').toLowerCase().includes(r.party.toLowerCase()) ? `<span class="rem">${esc(r.party)}</span>` : ''}</td>
			<td class="num">${num(r.debit) ? esc(amount(r.debit)) : ''}</td>
			<td class="num">${num(r.credit) ? esc(amount(r.credit)) : ''}</td></tr>`).join('');
		return `${rate}${e.problem ? `<div class="eai-alert warn" style="margin:0 0 10px"><i class="fa-solid fa-circle-exclamation"></i><div>${esc(e.problem)}
				${d.can.manual ? `<br>${__('Use Open journal entry to complete it in the form.')}` : ''}</div></div>` : ''}
			${rows ? `<div class="eai-je-box">
			<table class="eai-je"><thead><tr><th>${__('Account')}</th><th class="num">${__('Debit')} (${esc(cur)})</th><th class="num">${__('Credit')} (${esc(cur)})</th></tr></thead>
			<tbody>${rows}</tbody>
			<tfoot><tr><td>${diff ? `<span class="eai-unbalanced"><i class="fa-solid fa-scale-unbalanced"></i> ${__('Not balanced')}</span>` : __('Total')}</td>
				<td class="num">${esc(amount(e.debit))}</td><td class="num">${esc(amount(e.credit))}</td></tr></tfoot></table></div>` : ''}`;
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
		else if (this.needs_invoice_no(d)) why = __('Type the invoice number first');
		else if (d.entry && d.entry.problem && !(d.reference && d.reference.edited)) why = d.entry.problem;
		const can_approve = can.approve && !blocked && !(['Queued', 'Reading', 'Failed'].includes(d.status));
		return `<div class="eai-actions">
			<button class="eai-btn approve eai-approve" ${can_approve ? '' : 'disabled'} title="${esc(why)}"><i class="fa-solid fa-check"></i>${__('Approve & submit')}</button>
			<button class="eai-btn eai-open-entry" ${can.manual && !blocked ? '' : 'disabled'} title="${d.reference ? esc(d.reference.name) + ': ' : ''}${__('Edit and submit it in the Journal Entry form. Submitting it there closes this document.')}"><i class="fa-solid fa-arrow-up-right-from-square"></i><span class="lbl">${__('Open journal entry')}</span></button>
			<span class="grow"></span>
			${why && !can_approve ? `<span class="why" title="${esc(why)}">${esc(why).slice(0, 60)}</span>` : ''}
			<div class="eai-menu-wrap">
				<button class="eai-btn icon eai-more" title="${__('More')}" aria-haspopup="true"><i class="fa-solid fa-ellipsis"></i></button>
				<div class="eai-menu" role="menu">
					<button data-act="good" ${can.feedback ? '' : 'disabled'}><i class="fa-regular fa-thumbs-up"></i>${d.feedback === 'Good' ? __('Undo “read correctly”') : __('Mark as read correctly')}</button>
					<button data-act="bad" ${can.feedback ? '' : 'disabled'}><i class="fa-regular fa-flag"></i>${d.feedback === 'Bad' ? __('Edit bad-result report') : __('Report a bad result')}</button>
					<button data-act="notes"><i class="fa-regular fa-note-sticky"></i>${d.notes ? __('Notes (1)') : __('Add a note')}</button>
					<hr>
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
		$d.find('a[data-select]').on('click', (e) => {
			e.preventDefault();
			const name = $(e.currentTarget).attr('data-select');
			if (this.rows.some(r => r.name === name)) return this.select(name);
			this.current = null; this.doc = null; this.search = name; this.view = 'inbox';
			this.render_view();
		});
		$d.find('.eai-toggle-more').on('click', (e) => { $d.find('[data-more]').prop('hidden', false); $(e.currentTarget).remove(); });

		// image viewer
		let rot = 0;
		$d.find('.eai-rotate').on('click', () => { rot = (rot + 90) % 360; $d.find('.eai-viewer-stage img').css('transform', `rotate(${rot}deg)`); });
		const zoom = () => $d.find('.eai-viewer-stage').toggleClass('zoom');
		$d.find('.eai-zoom').on('click', zoom);
		$d.find('.eai-viewer-stage img').on('click', zoom);

		// actions
		$d.find('.eai-approve').on('click', () => this.approve());
		$d.find('.eai-open-entry').on('click', () => this.open_entry());
		$d.find('.eai-close').on('click', () => this.close_doc());
		$d.find('.eai-retake-btn').on('click', () => this.take_photo(d.name));
		$d.find('.eai-rate-change').on('click', () => { this.rate_edit = d.name; this.render_detail(); $d.find('.eai-rate-input').focus().select(); });
		$d.find('.eai-rate-cancel').on('click', () => { this.rate_edit = null; this.render_detail(); });
		const $rate = $d.find('.eai-rate-input');
		const rate_hint = () => {
			const $h = $d.find('.eai-rate-hint'), v = num($rate.val()), t = num($h.attr('data-total'));
			if (v > 0 && t) $h.text(__('This invoice: {0} {1}', [format_number(t * v, null, 2), $h.attr('data-cur')]));
		};
		$rate.on('input', rate_hint).on('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.confirm_rate(); } });
		$d.find('.eai-rate-ok').on('click', () => this.confirm_rate());
		$d.find('.eai-invno-ok').on('click', () => this.confirm_invoice_no());
		$d.find('.eai-invno-input').on('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.confirm_invoice_no(); } });
		const $menu = $d.find('.eai-menu');
		$d.find('.eai-more').on('click', (e) => { e.stopPropagation(); $menu.toggleClass('open'); });
		$(document).off('click.eaimenu').on('click.eaimenu', () => $menu.removeClass('open'));
		$menu.on('click', 'button[data-act]', (e) => {
			$menu.removeClass('open');
			const act = $(e.currentTarget).attr('data-act');
			if (act === 'good') this.send_feedback(d.feedback === 'Good' ? '' : 'Good');
			if (act === 'bad') this.report_dialog();
			if (act === 'notes') this.notes_dialog();
			if (act === 'manual') this.make_manual();
			if (act === 'read_again') this.read_again();
			if (act === 'delete') this.delete_doc();
			if (act === 'form') window.open(`/app/expense-document/${encodeURIComponent(d.name)}`, '_blank', 'noopener');
		});
	}

	notes_dialog() {
		const d = this.doc;
		const dlg = new frappe.ui.Dialog({
			title: __('Notes on {0}', [d.name]),
			fields: [{ fieldtype: 'Small Text', fieldname: 'notes', default: d.notes || '',
				description: __('For the team: what you checked, who to ask, why it was booked this way') }],
			primary_action_label: __('Save'),
			primary_action: async (v) => {
				try {
					d.modified = await api('save_notes', { name: d.name, notes: v.notes || '' });
					d.notes = v.notes || '';
					dlg.hide();
					frappe.show_alert({ message: __('Notes saved.'), indicator: 'green' });
					this.refresh_list();
				} catch (e) { /* shown */ }
			},
		});
		dlg.show();
	}

	report_dialog() {
		const d = this.doc;
		const had = d.feedback === 'Bad';
		const reasons = (d.feedback_reasons || '').split('\n').filter(Boolean);
		const dlg = new frappe.ui.Dialog({
			title: __('Report a bad result'),
			fields: [
				{ fieldtype: 'MultiCheck', fieldname: 'reasons', label: __('What was wrong'), columns: 2,
					options: this.boot.feedback_reasons.map(r => ({ label: __(r), value: r, checked: reasons.includes(r) ? 1 : 0 })) },
				{ fieldtype: 'Small Text', fieldname: 'note', label: __('Note'), default: d.feedback_note || '',
					description: __('What was wrong, and what it should have been') },
			],
			primary_action_label: had ? __('Update report') : __('Send report'),
			primary_action: (v) => {
				const picked = v.reasons || [];
				if (!picked.length && !v.note) { frappe.show_alert({ message: __('Pick what was wrong, or write a note.'), indicator: 'orange' }); return; }
				dlg.hide();
				this.send_feedback('Bad', picked, v.note);
			},
			secondary_action_label: had ? __('Withdraw report') : __('Cancel'),
			secondary_action: () => { dlg.hide(); if (had) this.send_feedback(''); },
		});
		dlg.show();
	}

	reload_if_stale(e) {
		const exc = e && e.exc_type;
		if (exc === 'TimestampMismatchError') this.load_doc(this.current, true);
	}

	async confirm_invoice_no() {
		const d = this.doc;
		if (!d || this.busy) return;
		const $in = this.$detail.find('.eai-invno-input');
		const no = ($in.val() || '').replace(/\s+/g, ' ').trim();
		if (!no) {
			frappe.show_alert({ message: __('Type the invoice number as printed on the document.'), indicator: 'orange' });
			$in.focus();
			return;
		}
		this.busy = true;
		this.$detail.find('.eai-invno-ok').prop('disabled', true).html(`<i class="fa-solid fa-circle-notch fa-spin"></i>`);
		try {
			this.doc = await api('set_invoice_no', { name: d.name, invoice_no: no, modified: d.modified });
			this.render_detail();
			this.refresh_list();
			frappe.show_alert({ message: this.doc.reference ? __('Invoice number saved; the draft is ready.')
				: this.doc.status === 'Duplicate' ? __('This invoice number is already booked.') : __('Invoice number saved.'),
				indicator: this.doc.status === 'Duplicate' ? 'red' : 'green' }, 5);
		} catch (e) {
			this.$detail.find('.eai-invno-ok').prop('disabled', false).text(__('Confirm'));
			this.reload_if_stale(e);
		} finally { this.busy = false; }
	}

	async confirm_rate() {
		const d = this.doc;
		if (!d || this.busy) return;
		const rate = num(this.$detail.find('.eai-rate-input').val());
		if (!(rate > 0)) {
			frappe.show_alert({ message: __('Enter the exchange rate (more than 0).'), indicator: 'orange' });
			this.$detail.find('.eai-rate-input').focus();
			return;
		}
		this.busy = true;
		try {
			this.doc = await api('set_exchange_rate', { name: d.name, rate, modified: d.modified });
			this.rate_edit = null;
			this.render_detail();
			this.refresh_list();
		} catch (e) { this.reload_if_stale(e); } finally { this.busy = false; }
	}

	async approve(confirm_warnings) {
		const d = this.doc;
		if (!d || this.busy) return;
		const doc = this.doc;
		this.busy = true;
		const $b = this.$detail.find('.eai-approve').prop('disabled', true).html(`<i class="fa-solid fa-circle-notch fa-spin"></i>${__('Submitting…')}`);
		try {
			const r = await api('approve', { name: doc.name, modified: doc.modified, confirm_warnings: confirm_warnings ? 1 : 0 });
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
		// Open the tab inside the click so pop-up blockers allow it; point it at the entry when ready.
		const tab = window.open('about:blank', '_blank');
		this.busy = true;
		try {
			const r = await api('open_entry', { name: this.doc.name, modified: this.doc.modified, confirm_warnings: confirm_warnings ? 1 : 0 });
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
		// Open the tab inside the click so pop-up blockers allow it; point it at the entry when ready.
		const tab = window.open('about:blank', '_blank');
		this.busy = true;
		try {
			const r = await api('make_manual', { name: this.doc.name, modified: this.doc.modified });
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
			this.doc = doc;
			this.render_detail();
			frappe.show_alert({ message: rating === 'Bad' ? __('Thanks — reported. It shows in Insights.') : rating ? __('Marked as read correctly.') : __('Report withdrawn.'), indicator: 'green' });
			this.refresh_list();
		} catch (e) { /* shown */ }
	}

	// ---------------------------------------------------------------- insights
	async render_insights() {
		this.$top.html(`${this.html_menu_button()}<h1>${__('Insights')}</h1><span class="eai-sub">${__('How well the AI reads, and where it needs help')}</span>
			<span class="eai-top-gap"></span>
			<div class="eai-seg">${[30, 90, 365].map(n => `<button data-days="${n}" class="${n === this.insight_days ? 'on' : ''}">${n === 365 ? __('1 year') : __('{0} days', [n])}</button>`).join('')}</div>
			${this.html_add_buttons()}`);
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
				${kpi(__('Reading cost'), s.cost_total == null ? '—' : usd(s.cost_total), s.cost_each == null ? '' : __('≈ US$ {0} a document · {1} documents', [format_number(s.cost_each, null, 3), s.cost_documents]))}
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
		return this.html_bars(weeks, this.series(), { label: w => w.label, fmt: n => n, axis: n => n, step: m => Math.max(1, Math.ceil(m / 3)) });
	}

	/** Stacked bars: one column per row, one colour per series. */
	html_bars(rows, S, o) {
		const tot = (w) => S.reduce((a, s) => a + (w[s.key] || 0), 0);
		const max = Math.max(...rows.map(tot), 0);
		const step = o.step(max);
		const top = step * 3;
		const sums = Object.fromEntries(S.map(s => [s.key, rows.reduce((a, w) => a + (w[s.key] || 0), 0)]));
		return `<div class="eai-legend">${S.map(s => `<span><i style="background:${s.color}"></i>${esc(s.label)} <b>${o.fmt(sums[s.key])}</b></span>`).join('')}</div>
			<div class="eai-chart ${rows.length > 8 ? 'many' : ''}">
				<div class="eai-chart-grid">${[3, 2, 1, 0].map(k => `<div><span>${o.axis(k * step)}</span></div>`).join('')}</div>
				${rows.map(w => `<div class="eai-bar-col" tabindex="0" aria-label="${esc(o.label(w))}: ${o.fmt(tot(w))}">
					<div class="eai-bar-stack">${S.filter(s => w[s.key]).map(s => `<i style="background:${s.color};height:${top ? (w[s.key] / top) * 100 : 0}%"></i>`).join('')}</div>
					<div class="eai-bar-x">${esc(o.label(w))}</div>
					<div class="eai-tip"><div style="font-weight:600;margin-bottom:4px">${esc(o.label(w))} · ${o.fmt(tot(w))}</div>
						${S.map(s => `<div><i style="background:${s.color}"></i>${esc(s.label)}<b>${o.fmt(w[s.key] || 0)}</b></div>`).join('')}</div>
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
		return `<table class="eai-table"><thead><tr><th>${__('Source', null, 'Expense AI')}</th><th class="num">${__('Lines')}</th><th class="num">${__('Kept')}</th></tr></thead><tbody>
			${sources.map(s => `<tr><td>${esc(label[s.source] || s.source)}</td><td class="num">${s.total}</td>
				<td class="num">${s.total ? Math.round(100 * s.kept / s.total) + '%' : '—'}</td></tr>`).join('')}</tbody></table>`;
	}

	html_corrected(rows) {
		if (!rows.length) return `<div class="eai-empty-note" style="padding:0 16px 16px">${__('No supplier needed corrections.')}</div>`;
		return `<table class="eai-table"><tbody>${rows.map(([sup, n]) => `<tr><td>${esc(sup)}</td>
			<td class="num">${__('{0} corrected', [n])}</td><td style="width:1%"><button class="eai-btn sm" data-rule-for="${esc(sup)}">${__('Add rule')}</button></td></tr>`).join('')}</tbody></table>`;
	}

	// ---------------------------------------------------------------- AI usage
	async render_usage() {
		this.$top.html(`${this.html_menu_button()}<h1>${__('AI usage')}</h1><span class="eai-sub">${__('Tokens used and what the AI costs')}</span>
			<span class="eai-top-gap"></span>
			<div class="eai-seg">${[30, 90, 365].map(n => `<button data-days="${n}" class="${n === this.insight_days ? 'on' : ''}">${n === 365 ? __('1 year') : __('{0} days', [n])}</button>`).join('')}</div>
			${this.html_add_buttons()}`);
		this.$top.find('[data-days]').on('click', (e) => { this.insight_days = +$(e.currentTarget).attr('data-days'); this.render_usage(); });
		this.$body.html(`<div class="eai-page-scroll"><div class="eai-page-inner"><div class="eai-card"><div class="eai-card-b">
			<div class="eai-skel" style="height:70px"></div></div></div></div></div>`);
		let u;
		try { u = await api('get_usage', { company: this.company, days: this.insight_days }); } catch (e) { return; }
		if (this.view !== 'usage') return;
		const kpi = (label, value, sub) => `<div class="eai-kpi"><div class="l">${label}</div><div class="v">${value}</div><div class="s">${sub}</div></div>`;
		const local = (v) => u.rate ? __('≈ {0}', [money(v * u.rate, u.currency)]) : '';
		const purposes = this.usage_series().filter(s => u.periods.some(p => p[s.key]) || u.by_purpose.some(g => g.key === s.key));
		const html = `
			<div class="eai-card eai-kpis">
				${kpi(__('Spent'), usd(u.total), local(u.total) || __('{0} AI calls', [u.calls]))}
				${kpi(__('This month'), usd(u.this_month), __('Last month: {0}', [usd(u.last_month)]))}
				${kpi(__('Per document'), u.per_document == null ? '—' : usd(u.per_document), __('{0} documents read', [u.documents]))}
				${kpi(__('Tokens'), tokens(u.input_tokens + u.output_tokens), __('{0} in · {1} out', [tokens(u.input_tokens), tokens(u.output_tokens)]))}
			</div>
			<div class="eai-two">
				<div class="eai-card"><div class="eai-card-h"><h3>${u.monthly ? __('Spend per month') : __('Spend per week')}</h3>
					<span class="aside"><div class="eai-seg"><button class="on" data-chart="bars">${__('Chart')}</button><button data-chart="table">${__('Table')}</button></div></span></div>
					<div class="eai-card-b eai-spend">${this.html_spend(u, purposes)}</div></div>
				<div class="eai-card"><div class="eai-card-h"><h3>${__('What the money goes on')}</h3></div>
					<div class="eai-card-b" style="padding:10px 0 0">${this.html_usage_purpose(u)}</div></div>
			</div>
			<div class="eai-two">
				<div class="eai-card"><div class="eai-card-h"><h3>${__('By AI model')}</h3><span class="aside">${__('Price per million tokens: in / out')}</span></div>
					<div class="eai-card-b" style="padding:10px 0 0">${this.html_usage_models(u)}</div></div>
				<div class="eai-card"><div class="eai-card-h"><h3>${__('By person')}</h3><span class="aside">${__('Who uploaded or read again')}</span></div>
					<div class="eai-card-b" style="padding:10px 0 0">${this.html_usage_people(u)}</div></div>
			</div>
			<div class="eai-card"><div class="eai-card-h"><h3>${__('Most expensive documents')}</h3><span class="aside">${__('Every reading counts, also readings done again')}</span></div>
				<div class="eai-card-b" style="padding:10px 0 0">${this.html_usage_documents(u)}</div></div>
			<p class="eai-usage-note">${this.usage_note(u)}</p>`;
		this.$body.find('.eai-page-inner').html(html);
		const $w = this.$body.find('.eai-spend');
		this.$body.find('[data-chart]').on('click', (e) => {
			const mode = $(e.currentTarget).attr('data-chart');
			this.$body.find('[data-chart]').removeClass('on'); $(e.currentTarget).addClass('on');
			$w.html(mode === 'table' ? this.html_spend_table(u, purposes) : this.html_spend(u, purposes));
		});
		this.$body.find('[data-open]').on('click', (e) => {
			e.preventDefault();
			const st = $(e.currentTarget).attr('data-status');
			this.view = st === 'Submitted' ? 'approved' : st === 'Manual' ? 'manual'
				: ['Ready', 'Draft Created'].includes(st) ? 'ready' : ['Needs Review', 'Failed', 'Duplicate'].includes(st) ? 'attention' : 'inbox';
			localStorage.setItem('eai_view', this.view);
			this.current = $(e.currentTarget).attr('data-open'); this.doc = null;
			this.render_view();
		});
	}

	usage_series() {
		return [
			{ key: 'Reading', label: __('Reading', null, 'Expense AI'), color: 'var(--eai-s1)' },
			{ key: 'Second reading', label: __('Second reading'), color: 'var(--eai-s2)' },
			{ key: 'Account choice', label: __('Account choice'), color: 'var(--eai-s3)' },
			{ key: 'Connection test', label: __('Connection test'), color: 'var(--eai-s4)' },
			{ key: 'Other', label: __('Other', null, 'Expense AI'), color: 'var(--eai-text-3)' },
		];
	}

	period_label(key, monthly) {
		if (!monthly) return 'W' + key.split('-W')[1];
		const [y, m] = key.split('-').map(Number);
		return new Date(y, m - 1, 1).toLocaleDateString(frappe.boot.lang || undefined, { month: 'short' });
	}

	html_spend(u, S) {
		if (!u.calls) return `<div class="eai-empty-note">${__('No AI calls in this period.')}</div>`;
		const nice = (m) => { const raw = (m || 0.01) / 3, p = Math.pow(10, Math.floor(Math.log10(raw))); return [1, 2, 2.5, 5, 10].map(k => k * p).find(k => k >= raw); };
		return this.html_bars(u.periods, S, { label: p => this.period_label(p.key, u.monthly), fmt: usd, axis: v => (v ? '$' + format_number(v, null, v >= 1 ? 0 : v >= 0.1 ? 2 : 3) : '0'), step: nice });
	}

	html_spend_table(u, S) {
		const tot = (p) => S.reduce((a, s) => a + (p[s.key] || 0), 0);
		return `<table class="eai-table"><thead><tr><th>${u.monthly ? __('Month') : __('Week')}</th>${S.map(s => `<th class="num">${esc(s.label)}</th>`).join('')}<th class="num">${__('Total')}</th></tr></thead>
			<tbody>${u.periods.map(p => `<tr><td>${esc(this.period_label(p.key, u.monthly))}</td>${S.map(s => `<td class="num">${usd(p[s.key] || 0)}</td>`).join('')}
				<td class="num"><b>${usd(tot(p))}</b></td></tr>`).join('')}</tbody></table>`;
	}

	html_usage_purpose(u) {
		if (!u.by_purpose.length) return `<div class="eai-empty-note" style="padding:0 16px 16px">${__('No AI calls in this period.')}</div>`;
		const label = Object.fromEntries(this.usage_series().map(s => [s.key, s.label]));
		return `<table class="eai-table"><thead><tr><th>${__('Purpose', null, 'Expense AI')}</th><th class="num">${__('Calls')}</th><th class="num">${__('Tokens')}</th>
			<th class="num">${__('Cost')}</th><th class="num">${__('Share', null, 'Expense AI')}</th></tr></thead><tbody>
			${u.by_purpose.map(g => `<tr><td>${esc(label[g.key] || g.key)}</td><td class="num">${g.calls}</td>
				<td class="num">${tokens(g.input_tokens + g.output_tokens)}</td><td class="num">${usd(g.cost)}</td>
				<td class="num">${u.total ? Math.round(100 * g.cost / u.total) + '%' : '—'}</td></tr>`).join('')}</tbody></table>`;
	}

	html_usage_models(u) {
		if (!u.by_model.length) return `<div class="eai-empty-note" style="padding:0 16px 16px">${__('No AI calls in this period.')}</div>`;
		return `<table class="eai-table"><thead><tr><th>${__('AI model')}</th><th class="num">${__('Calls')}</th><th class="num">${__('Input tokens')}</th>
			<th class="num">${__('Output tokens')}</th><th class="num">${__('Price')}</th><th class="num">${__('Cost')}</th></tr></thead><tbody>
			${u.by_model.map(g => `<tr><td>${esc(g.key || '—')}</td><td class="num">${g.calls}</td><td class="num">${tokens(g.input_tokens)}</td>
				<td class="num">${tokens(g.output_tokens)}</td>
				<td class="num" style="white-space:nowrap">${g.price ? `$${g.price[0]} / $${g.price[1]}` : `<span class="warn">${__('Not known')}</span>`}</td>
				<td class="num">${usd(g.cost)}</td></tr>`).join('')}</tbody></table>`;
	}

	html_usage_people(u) {
		if (!u.by_user.length) return `<div class="eai-empty-note" style="padding:0 16px 16px">${__('No AI calls in this period.')}</div>`;
		return `<table class="eai-table"><thead><tr><th>${__('Person')}</th><th class="num">${__('Documents')}</th><th class="num">${__('Calls')}</th>
			<th class="num">${__('Cost')}</th></tr></thead><tbody>
			${u.by_user.map(g => `<tr><td>${esc(g.key ? ((frappe.user_info(g.key) || {}).fullname || g.key) : '—')}</td><td class="num">${g.documents}</td>
				<td class="num">${g.calls}</td><td class="num">${usd(g.cost)}</td></tr>`).join('')}</tbody></table>`;
	}

	html_usage_documents(u) {
		if (!u.top_documents.length) return `<div class="eai-empty-note" style="padding:0 16px 16px">${__('No documents read in this period.')}</div>`;
		return `<table class="eai-table"><thead><tr><th>${__('Document')}</th><th>${__('Supplier')}</th><th class="num">${__('Calls')}</th>
			<th class="num">${__('Tokens')}</th><th class="num">${__('Cost')}</th></tr></thead><tbody>
			${u.top_documents.map(g => `<tr><td>${g.deleted ? `${esc(g.key)} <span class="eai-empty-note" style="padding:0;display:inline">· ${__('deleted')}</span>`
					: `<a href="#" data-open="${esc(g.key)}" data-status="${esc(g.status || '')}">${esc(g.key)}</a>`}</td>
				<td>${esc(g.supplier || '—')}${g.invoice_no ? `<div class="eai-empty-note" style="padding:0">${esc(g.invoice_no)}</div>` : ''}</td>
				<td class="num">${g.calls}</td><td class="num">${tokens(g.input_tokens + g.output_tokens)}</td><td class="num">${usd(g.cost)}</td></tr>`).join('')}
			</tbody></table>`;
	}

	usage_note(u) {
		const parts = [__('Costs are worked out from the tokens each call used and the price per million tokens shown above; the OpenAI bill is the final figure.')];
		if (u.rate) parts.push(__('Converted at {0} {1} per US$ (latest Currency Exchange).', [format_number(u.rate, null, 2), u.currency]));
		if (u.estimated) parts.push(__('{0} documents read before the log started are estimated from their totals; documents deleted before then are not counted.', [u.estimated]));
		if (u.unpriced) parts.push(__('{0} calls used a model with no price in the app and are counted as 0.', [u.unpriced]));
		return parts.map(esc).join(' ');
	}

	// ---------------------------------------------------------------- rules
	async render_rules() {
		this.$top.html(`${this.html_menu_button()}<h1>${__('Account rules')}</h1><span class="eai-sub">${__('Always book a supplier, or a word on its lines, to one account — before the AI is asked')}</span>
			<span class="eai-top-gap"></span>
			${this.html_add_buttons()}`);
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
			<th class="num">${__('Used', null, 'Expense AI')}</th><th>${__('Withholding')}</th><th>${__('On', null, 'Expense AI')}</th><th></th></tr></thead><tbody>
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
