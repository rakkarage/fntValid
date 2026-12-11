//#region 🧠 State

/** @typedef {{ x:number, y:number, w:number, h:number, xo:number, yo:number, xa:number }} Glyph */
/** @typedef {{ [code:number]: Glyph }} CharMap */
/** @typedef {{ l:number, t:number, r:number, b:number }} InkBox */
/** @typedef {{ face:string, size:number, scaleW:number, scaleH:number, pageFile:string, file:string }} Header */
/**
 * @typedef {{
 *   label: string,
 *   hint: string | (() => string),
 *   test: (g: Glyph, ch: string, code: number) => boolean,
 *   fix?: { label: string, title?: string, run: () => void }
 * }} Rule
 */

/** charCode -> { x, y, w, h, xo, yo, xa }  (atlas rect + offsets) */
/** @type {CharMap} */
let glyphs = {};

/** Font header fields from the "info", "common", and "page" lines. */
/** @type {Header} */
let header = { face: "", size: 0, scaleW: 0, scaleH: 0, pageFile: "", file: "" };

/** Baseline y and line height, in glyph space. */
let baseline = 0;
let lineHeight = 0;

/**
 * Top/bottom gaps baked into the metrics. On load they are inferred from the
 * file (min yoffset, lineHeight − lowest bottom) so the global checks compare
 * against the font's own spacing instead of an arbitrary zero. Auto-fix may
 * overwrite them with one-shot values from #top/#gap, which are cleared once
 * baked into yoffset/lineHeight.
 */
let appliedTopGap = 0;
let appliedBotGap = 0;

/** Currently selected char code (65 = 'A' by default). */
let selectedCode = 65;

/** The atlas PNG. */
let atlasImage = new Image();

/** Cached per-glyph ink bounds in atlas px: code -> {l,t,r,b}, or null if blank. */
/** @type {Record<number, InkBox|null> | null} */
let inkCache = null;

/** Set when the atlas canvas can't be read (e.g. file:// taint, no image). */
let inkReadFailed = false;

/** Char codes (numbers) that fail at least one check. */
/** @type {Set<number>} */
let badChars = new Set();

/** Raw lines preserved verbatim for round-trip export. */
/** @type {Record<string,string>} */ let extraInfoAttrs = {};
/** @type {Record<string,string>} */ let extraCommonAttrs = {};
/** @type {string[]} */ let pageLines = [];
/** @type {string[]} */ let kerningLines = [];

/**
 * Short for document.getElementById.
 * Throws early with a clear message if an id is missing or misspelled.
 * @param {string} id
 * @returns {HTMLElement}
 */
const $ = id => {
	const el = document.getElementById(id);
	if (!el) throw new Error(`Missing element #${id}`);
	return el;
};

/** @type {(id:string) => HTMLInputElement} */
const $input = id => /** @type {HTMLInputElement} */($(id));

/** @type {(id:string) => HTMLCanvasElement} */
const $canvas = id => /** @type {HTMLCanvasElement} */($(id));

/** @type {(id:string) => HTMLTextAreaElement} */
const $textarea = id => /** @type {HTMLTextAreaElement} */($(id));

/** @type {(id:string) => HTMLSelectElement} */
const $select = id => /** @type {HTMLSelectElement} */($(id));

/** Like $, but for a CSS selector; the matched element is expected to exist.
 * @param {string} sel
 * @returns {HTMLElement}
 */
const $sel = sel => {
	const el = document.querySelector(sel);
	if (!el) throw new Error(`Missing element ${sel}`);
	return /** @type {HTMLElement} */ (el);
};

/** Clear a stale Auto-fix log so it doesn't describe a previously loaded font. */
const clearFixLog = () => { $("fixlog").textContent = ""; };

/** @param {string} name */
const cssVar = name =>
	getComputedStyle(document.documentElement).getPropertyValue(name).trim();
/** @param {number} code */
const charFromCode = code => String.fromCharCode(code);
/** @param {number} code */
const glyphLabel = code => code === 32 ? "\u2423" : charFromCode(code);
const hasGlyphs = () => Object.keys(glyphs).length > 0;

//#endregion

//#region 🎨 Rendering

/** Orchestrates a full redraw. Each step is in its own function below. */
function redrawAll() {
	if (!hasGlyphs()) {
		showEmptyState();
		return;
	}
	showOverlays();
	runChecks();
	renderGlyphGrid();
	syncFormFields();
	drawGlyphAnatomy();
	drawAtlasOverview();
}

function showEmptyState() {
	const summary = $("sum");
	summary.textContent = "";
	summary.className = "pill";

	$("fname").textContent = "";
	$canvas("anat").setAttribute("aria-label", "Character anatomy preview. Load a font to see a glyph.");
	$canvas("atlas").setAttribute("aria-label", "Font atlas overview. Load a font to see the atlas.");

	$("chk").innerHTML = "";
	$("grid").innerHTML = "";
	$("selinfo").textContent = "Load a .fnt + .png, or use a demo.";
	$("anaInfo").innerHTML = "";
	$("vb").textContent = "";
	$("vl").textContent = "";
	$("vgap").textContent = "";
	$("vbot").textContent = "";
	$("xa").textContent = "";
	$("vbd").textContent = "";

	$sel(".overlay-top").style.display = "none";
	$sel(".overlay-bottom").style.display = "none";

	const atlasCanvas = $canvas("atlas");
	const anatCanvas = $canvas("anat");
	const atlasCtx = /** @type {CanvasRenderingContext2D} */ (atlasCanvas.getContext("2d"));
	const anatCtx = /** @type {CanvasRenderingContext2D} */ (anatCanvas.getContext("2d"));
	atlasCtx.clearRect(0, 0, atlasCanvas.width, atlasCanvas.height);
	anatCtx.clearRect(0, 0, anatCanvas.width, anatCanvas.height);
}

function showOverlays() {
	$sel(".overlay-top").style.display = "";
	$sel(".overlay-bottom").style.display = "";
}

/** @param {HTMLCanvasElement} canvasEl @param {number} width @param {number} height
 * @returns {CanvasRenderingContext2D}
 */
function makeCanvasContext(canvasEl, width, height) {
	// Reassigning width/height clears and reallocates the backing store. When
	// the frame is unchanged, reuse it — every caller repaints the full canvas.
	if (canvasEl.width !== width || canvasEl.height !== height) {
		canvasEl.width = width;
		canvasEl.height = height;
	}
	const ctx = /** @type {CanvasRenderingContext2D} */ (canvasEl.getContext("2d"));
	ctx.imageSmoothingEnabled = false;
	return ctx;
}

/** @type {HTMLCanvasElement|null} */
let checkerTile = null;
/** Neutral checkerboard behind atlas/anatomy so white and black glyphs stay visible in both themes.
 * @param {CanvasRenderingContext2D} ctx @param {number} w @param {number} h */
function drawCheckerBg(ctx, w, h) {
	if (!checkerTile) {
		checkerTile = document.createElement("canvas");
		checkerTile.width = 16; checkerTile.height = 16;
		const p = /** @type {CanvasRenderingContext2D} */ (checkerTile.getContext("2d"));
		p.fillStyle = "#8c8c8c"; p.fillRect(0, 0, 16, 16);
		p.fillStyle = "#787878"; p.fillRect(0, 0, 8, 8); p.fillRect(8, 8, 8, 8);
	}
	ctx.fillStyle = /** @type {CanvasPattern} */ (ctx.createPattern(checkerTile, "repeat"));
	ctx.fillRect(0, 0, w, h);
}

/**
 * The anatomy preview's frame, computed from every glyph so it is identical
 * for every selection. Using only the selected glyph made the canvas aspect
 * ratio (and thus its displayed height) change as you switched characters,
 * which caused visible flicker. The frame covers the union of all glyph
 * offset boxes plus the fixed top/base/lineHeight guides.
 */
/** @returns {{ left:number, right:number, top:number, bottom:number, maxBottom:number }} */
function anatomyFrame() {
	const codes = Object.keys(glyphs).map(Number);
	let left = 0, right = 1, top = 0, bottom = Math.max(lineHeight, baseline);
	let maxBottom = 0;
	for (const code of codes) {
		const g = glyphs[code];
		left = Math.min(left, g.xo);
		right = Math.max(right, g.xa, g.xo + g.w);
		top = Math.min(top, g.yo);
		maxBottom = Math.max(maxBottom, g.yo + g.h);
		bottom = Math.max(bottom, maxBottom);
	}
	return { left, right, top, bottom, maxBottom };
}

function drawGlyphAnatomy() {
	const glyph = glyphs[selectedCode];
	const ZOOM = 28;
	const PAD_X = 2, PAD_Y = 1; // symmetric, in glyph-space units
	const MIN_W = 8;            // keeps tiny fonts from making a sliver canvas

	const frame = anatomyFrame();
	const contentLeft = frame.left;
	const contentRight = frame.right;
	const contentTop = frame.top;
	const contentBottom = frame.bottom;

	// Pad narrow content out to MIN_W and keep it centered.
	const contentW = contentRight - contentLeft;
	const span = Math.max(MIN_W, contentW);
	const extra = span - contentW;

	// Map glyph-space (0,0) to (originX, originY) inside the canvas.
	const originX = (PAD_X - contentLeft + extra / 2) * ZOOM;
	const originY = (PAD_Y - contentTop) * ZOOM;
	const W = Math.ceil((span + PAD_X * 2) * ZOOM);
	const H = Math.ceil((contentBottom - contentTop + PAD_Y * 2) * ZOOM);

	const ctx = makeCanvasContext($canvas("anat"), W, H);

	drawCheckerBg(ctx, W, H);

	// faint advance x lineHeight box
	ctx.fillStyle = "rgba(120,120,200,.12)";
	ctx.fillRect(originX, originY, glyph.xa * ZOOM, lineHeight * ZOOM);

	// The red y=0 guide doubles as a two-axis anchor at the glyph origin:
	// this is its vertical half. Drawn behind the glyph so the bitmap stays
	// readable; the horizontal half is drawn with the other guides below.
	ctx.strokeStyle = cssVar("--r");
	ctx.lineWidth = 2;
	ctx.beginPath();
	ctx.moveTo(originX, 0);
	ctx.lineTo(originX, H);
	ctx.stroke();

	// scaled-up glyph
	ctx.drawImage(
		atlasImage,
		glyph.x, glyph.y, glyph.w, glyph.h,
		originX + glyph.xo * ZOOM,
		originY + glyph.yo * ZOOM,
		glyph.w * ZOOM,
		glyph.h * ZOOM
	);

	// dashed bounding box, inset half a pixel so it sits on the glyph edge
	ctx.setLineDash([4, 3]);
	ctx.lineWidth = 1;
	ctx.strokeStyle = cssVar("--mut");
	ctx.strokeRect(
		originX + glyph.xo * ZOOM + 0.5,
		originY + glyph.yo * ZOOM + 0.5,
		glyph.w * ZOOM - 1,
		glyph.h * ZOOM - 1
	);
	ctx.setLineDash([]);

	const glyphBottom = glyph.yo + glyph.h;

	// Guide lines span the full canvas width. Drawn in this order so that
	// when several share a y, base (green) ends up on top.
	const guides = [
		{ y: glyphBottom, col: cssVar("--o") },
		{ y: lineHeight, col: cssVar("--b") },
		{ y: 0, col: cssVar("--r") },
		{ y: baseline, col: cssVar("--g") },
	];
	ctx.lineWidth = 2;
	for (const g of guides) {
		const gy = originY + g.y * ZOOM;
		ctx.strokeStyle = g.col;
		ctx.beginPath();
		ctx.moveTo(0, gy);
		ctx.lineTo(W, gy);
		ctx.stroke();
	}

	// vertical xadvance line
	ctx.strokeStyle = cssVar("--p");
	ctx.beginPath();
	ctx.moveTo(originX + glyph.xa * ZOOM, originY);
	ctx.lineTo(originX + glyph.xa * ZOOM, originY + lineHeight * ZOOM);
	ctx.stroke();

	// legend readouts (HTML overlay / row beneath the canvas)
	const descenderDepth = glyphBottom - baseline;
	$("vb").textContent = String(baseline);
	$("vl").textContent = String(lineHeight);
	const bottomSlack = lineHeight - frame.maxBottom;
	$("vgap").textContent = bottomSlack < 0 ? `(${bottomSlack})` : String(bottomSlack);
	$("vgap").className = bottomSlack < 0 ? "warn" : "";
	// Both delta rows follow the same shape: X + delta = result, with the
	// delta inline as an operand and warning-colored when non-zero.
	$("vbbase").textContent = String(baseline);
	$("vbot").textContent = String(glyphBottom);
	$("xa").textContent = String(glyph.xa);
	$("vbd").textContent = descenderDepth < 0 ? `(${descenderDepth})` : String(descenderDepth);
	$("vbd").className = descenderDepth ? "warn" : "";
	// Build with text nodes: a font can contain `&`, `<` or `"` as a char id.
	const label = document.createElement("b");
	label.style.fontSize = "1.6em";
	label.textContent = `\u201C${charFromCode(selectedCode)}\u201D`;
	const idLabel = document.createElement("span");
	idLabel.className = "mut";
	idLabel.textContent = `id ${selectedCode}`;
	$("anaInfo").replaceChildren(label, " ", idLabel);
}

function drawAtlasOverview() {
	const ZOOM = 4;
	const ctx = makeCanvasContext($canvas("atlas"), header.scaleW * ZOOM, header.scaleH * ZOOM);

	drawCheckerBg(ctx, ctx.canvas.width, ctx.canvas.height);
	ctx.drawImage(atlasImage, 0, 0, header.scaleW * ZOOM, header.scaleH * ZOOM);

	// yellow tint over failing glyphs
	ctx.fillStyle = "rgba(255,199,60,.32)";
	badChars.forEach(code => {
		const g = glyphs[code];
		if (g) ctx.fillRect(g.x * ZOOM, g.y * ZOOM, g.w * ZOOM, g.h * ZOOM);
	});

	// accent outline on selected
	const sel = glyphs[selectedCode];
	ctx.strokeStyle = cssVar("--acc");
	ctx.lineWidth = 2;
	ctx.strokeRect(sel.x * ZOOM, sel.y * ZOOM, sel.w * ZOOM, sel.h * ZOOM);
}

function renderGlyphGrid() {
	const container = $("grid");
	container.innerHTML = "";

	for (const codeStr of Object.keys(glyphs)) {
		const code = Number(codeStr);
		const btn = document.createElement("button");
		btn.textContent = glyphLabel(code);
		btn.className =
			(badChars.has(code) ? "bad " : "") +
			(code === selectedCode ? "on" : "");
		btn.title = `id ${code}`;
		btn.setAttribute("aria-label",
			`Select ${code === 32 ? "space" : charFromCode(code)}, id ${code}` +
			(badChars.has(code) ? ", fails a check" : ""));
		btn.setAttribute("aria-pressed", String(code === selectedCode));
		btn.onclick = () => { selectedCode = code; redrawAll(); };
		container.appendChild(btn);
	}
}

function syncFormFields() {
	const glyph = glyphs[selectedCode];
	$input("iyo").value = String(glyph.yo);
	$input("ixo").value = String(glyph.xo);
	$input("ixa").value = String(glyph.xa);
	$input("ibase").value = String(baseline);
	$input("ilh").value = String(lineHeight);

	$("selinfo").textContent =
		`id ${selectedCode} \u201C${charFromCode(selectedCode)}\u201D ` +
		`${glyph.w}\u00D7${glyph.h} @ ${glyph.x},${glyph.y}`;
	$("fname").textContent = (header.file ? `${header.file} \u00B7 ` : "") + `${header.face} \u00B7 ${header.size}px`;
	// Canvases are role=img, so keep their accessible names in sync with what
	// the sighted user sees (selection, metrics and pass/fail count).
	const total = Object.keys(glyphs).length;
	const flagged = badChars.size;
	$canvas("anat").setAttribute("aria-label",
		`Character ${charFromCode(selectedCode)} (id ${selectedCode}): ` +
		`xoffset ${glyph.xo}, yoffset ${glyph.yo}, width ${glyph.w}, height ${glyph.h}, ` +
		`xadvance ${glyph.xa}. Baseline ${baseline}, lineHeight ${lineHeight}. ` +
		`Red guide at the top/origin, green at the baseline, blue at lineHeight, ` +
		`orange at the glyph bottom, purple at the advance.`);
	$canvas("atlas").setAttribute("aria-label",
		`Font atlas${header.pageFile ? ` from ${header.pageFile}` : ""}: ${total} glyphs, ` +
		`${flagged ? `${flagged} flagged by checks` : "all checks passing"}. ` +
		`Selected ${charFromCode(selectedCode)} (id ${selectedCode}). ` +
		`Click the atlas or use the glyph buttons to choose another.`);
}

//#endregion

//#region 📐 Ink Box / Trim

/** Drop cached ink bounds (call whenever the atlas or a rect changes;
 *  nudging xoffset/yoffset does not affect them). */
const invalidateInkCache = () => { inkCache = null; };

/** Tight bounding box of non-transparent pixels inside a glyph's atlas
 *  rect. Returns null for a blank glyph, or when pixels can't be read.
 *  @param {number} code
 *  @returns {InkBox|null}
 */
function inkBox(code) {
	if (!inkCache) inkCache = {};
	if (code in inkCache) return inkCache[code];
	const g = glyphs[code];
	if (g.w <= 0 || g.h <= 0) return inkCache[code] = null; // no pixels to read
	const c = document.createElement("canvas");
	c.width = g.w;
	c.height = g.h;
	const cx = /** @type {CanvasRenderingContext2D} */ (c.getContext("2d", { willReadFrequently: true }));
	let d;
	try {
		cx.drawImage(atlasImage, g.x, g.y, g.w, g.h, 0, 0, g.w, g.h);
		d = cx.getImageData(0, 0, g.w, g.h).data;
	} catch {
		inkReadFailed = true;
		inkCache = null; // let a later redraw retry once an image is loaded
		return null;
	}
	let l = g.w, t = g.h, r = -1, b = -1;
	for (let y = 0; y < g.h; y++) {
		for (let x = 0; x < g.w; x++) {
			if (d[(y * g.w + x) * 4 + 3] > 0) {
				if (x < l) l = x;
				if (x > r) r = x;
				if (y < t) t = y;
				if (y > b) b = y;
			}
		}
	}
	return inkCache[code] = r < 0 ? null : { l, t, r: r + 1, b: b + 1 };
}

/** True when a glyph's rect has transparent padding on any edge.
 *  @param {number} code */
function hasBlankEdges(code) {
	const k = inkBox(code), g = glyphs[code];
	return !!k && (k.l > 0 || k.t > 0 || k.r < g.w || k.b < g.h);
}

/** Any glyph currently failing the blank-edge rule? */
function needsTrim() {
	return Object.keys(glyphs).map(Number).some(code => hasBlankEdges(code));
}

/** Crop every non-blank glyph's rect to its ink. Offsets move with it so
 *  the glyph renders identically; advances are left untouched. */
function trimGlyphs() {
	for (const code of Object.keys(glyphs).map(Number)) {
		const k = inkBox(code), g = glyphs[code];
		if (!k) continue; // blank glyph (e.g. space): leave alone
		g.x += k.l;
		g.y += k.t;
		g.xo += k.l;
		g.yo += k.t;
		g.w = k.r - k.l;
		g.h = k.b - k.t;
	}
	invalidateInkCache();
}

/** Trim-only shortcut. Auto-fix calls trimGlyphs() before its metric math. */
function trimAll() {
	trimGlyphs();
	redrawAll();
}

//#endregion

//#region ✅ Checks

function runChecks() {
	inkReadFailed = false;
	const descenderChars = $input("dset").value;
	const hangingChars = $input("hangset").value;
	/** @param {string} ch */
	const isDescender = ch => descenderChars.includes(ch);
	/** @param {string} ch */
	const mayHang = ch => isDescender(ch) || hangingChars.includes(ch);
	/** @param {string} ch */
	const isAlnum = ch => /[A-Za-z0-9]/.test(ch);
	/** @param {Glyph} g */
	const glyphBottom = g => g.yo + g.h;

	/** @type {Rule[]} */
	const rules = [
		{
			label: "Rect has blank edges",
			hint: () => inkReadFailed
				? "can't read pixels, use Open .fnt + .png"
				: "rect \u2260 ink bbox",
			test: (_g, _ch, code) => hasBlankEdges(code),
			fix: {
				label: "Trim",
				title: "Trim only (lossless) \u2014 Auto-fix trims too",
				run: trimAll,
			},
		},
		{
			label: "Above top",
			hint: "yoffset < 0",
			test: g => g.yo < 0,
		},
		{
			label: "Not on baseline",
			hint: "bottom \u2260 base",
			test: (g, ch) =>
				isAlnum(ch) && !mayHang(ch) && glyphBottom(g) !== baseline,
		},
		{
			label: "Descender too high",
			hint: "tail \u2264 base",
			test: (g, ch) => isDescender(ch) && glyphBottom(g) <= baseline,
		},
		{
			label: "Past lineHeight",
			hint: "overflows line box",
			test: g => glyphBottom(g) > lineHeight,
		},
		{
			label: "Outside atlas",
			hint: "leaves PNG",
			test: g =>
				g.x < 0 || g.y < 0 ||
				g.x + g.w > header.scaleW ||
				g.y + g.h > header.scaleH,
		},
		{
			label: "Advance too small",
			hint: "wider than advance \u00B7 trim, else real ink",
			test: g => g.xa < g.xo + g.w,
		},
	];

	const resultsEl = $("chk");
	resultsEl.innerHTML = "";
	badChars = new Set();
	let totalFailingRules = 0;

	/**
	 * @param {boolean} pass
	 * @param {string} label
	 * @param {string | (() => string)} hint
	 * @param {number} [count]
	 * @param {number[]} [failingCodes]
	 * @param {{ label:string, title?:string, run:() => void }} [fix]
	 */
	const renderRow = (pass, label, hint, count, failingCodes, fix) => {
		if (!pass) totalFailingRules++;
		const hintText = typeof hint === "function" ? hint() : hint;

		const row = document.createElement("div");
		row.className = "chk " + (pass ? "ok" : "no");
		row.setAttribute("role", "listitem");
		row.innerHTML =
			`<p><span class="ic" aria-hidden="true">${pass ? "\u2713" : "\u2717"}</span>` +
			`<span class="sr-only">${pass ? "Pass" : "Fail"}: </span>` +
			`<span class="t">${label}</span>` +
			`<span class="mut">${hintText}</span>` +
			(count == null ? "" :
				`<span class="cnt" style="color:var(${pass ? "--g" : "--y"})">${count}` +
				`<span class="sr-only"> glyphs failing</span></span>`) +
			`</p>`;

		if (failingCodes && failingCodes.length) {
			const chips = document.createElement("div");
			chips.className = "chips";
			for (const code of failingCodes) {
				const b = document.createElement("button");
				b.textContent = glyphLabel(code);
				b.className = code === selectedCode ? "on" : "";
				b.setAttribute("aria-label",
					`Select ${code === 32 ? "space" : charFromCode(code)}, id ${code}` +
					(code === selectedCode ? ", selected" : ""));
				b.setAttribute("aria-pressed", String(code === selectedCode));
				b.onclick = () => { selectedCode = code; redrawAll(); };
				chips.appendChild(b);
			}
			row.appendChild(chips);

			if (fix) {
				const btns = document.createElement("div");
				btns.className = "btns";
				btns.style.margin = "6px 0 0";
				const b = document.createElement("button");
				b.textContent = fix.label;
				if (fix.title) b.title = fix.title;
				b.onclick = fix.run;
				btns.appendChild(b);
				row.appendChild(btns);
			}
		}
		resultsEl.appendChild(row);
	};

	for (const rule of rules) {
		const failingCodes = Object.keys(glyphs)
			.map(Number)
			.filter(code => rule.test(glyphs[code], charFromCode(code), code));
		for (const code of failingCodes) badChars.add(code);
		renderRow(
			failingCodes.length === 0,
			rule.label,
			rule.hint,
			failingCodes.length,
			failingCodes,
			rule.fix
		);
	}

	// two global checks
	const allGlyphs = Object.values(glyphs);
	if (allGlyphs.length) {
		const desiredTopGap = appliedTopGap;
		const desiredBotGap = appliedBotGap;

		const highestY = Math.min(...allGlyphs.map(g => g.yo));
		const lowestBottom = Math.max(...allGlyphs.map(g => g.yo + g.h));

		renderRow(
			highestY === desiredTopGap,
			"Top edge aligned",
			highestY === desiredTopGap
				? "highest glyph at top gap"
				: `highest glyph at top gap \u00B7 expected ${desiredTopGap}, got ${highestY}`
		);

		renderRow(
			lineHeight === lowestBottom + desiredBotGap,
			"Line height fits",
			lineHeight === lowestBottom + desiredBotGap
				? "lowest glyph + bottom gap"
				: `lowest glyph + bottom gap \u00B7 expected ${lowestBottom + desiredBotGap}, got ${lineHeight}`
		);
	}

	const pill = $("sum");
	pill.textContent = badChars.size
		? `${badChars.size}/${Object.keys(glyphs).length} glyphs flagged`
		: (totalFailingRules ? "line box needs a fix" : "All checks pass");
	pill.className = "pill" + (totalFailingRules ? "" : " ok");
}

//#endregion

//#region 🔧 Auto-Fix

/** @param {number[]} values @returns {number|null} */
function mostCommonValue(values) {
	/** @type {Record<number, number>} */
	const counts = {};
	for (const v of values) counts[v] = (counts[v] || 0) + 1;
	const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
	return top ? Number(top[0]) : null;
}

function autoFix() {
	// Lossless; the math below assumes tight rects.
	if (needsTrim()) trimGlyphs();

	const descenderChars = $input("dset").value;
	const hangingChars = $input("hangset").value;
	// An empty command field means "no new gap" — reuse the applied target so
	// re-running Auto-fix is idempotent instead of undoing the last gap.
	const topGap = $input("top").value === "" ? appliedTopGap : Number($input("top").value);
	const rawBottomGap = $input("gap").value === "" ? appliedBotGap : Number($input("gap").value);
	/** @type {string[]} */
	const log = [];
	// Gofnt writes lineHeight from the TTF's ascent+descent, which can be shorter
	// than the real ink when glyphs have swashes (Venice's Y/f/J hang below the
	// declared descent). A negative bottom gap therefore isn't a target: baking
	// it back in would leave "Past lineHeight" failing forever. When the font
	// already has top air, keep 1px of bottom clearance (the common case: a
	// 15/20px design exported 1px short, touching bottom but not top). When
	// there is no top air to balance, end at the lowest ink.
	let bottomGap = Math.max(0, rawBottomGap);
	if (rawBottomGap < 0) {
		if (topGap > 0) {
			bottomGap = 1;
			log.push(`Bottom gap ${rawBottomGap} was negative; kept 1px bottom clearance (top has ${topGap}px air).`);
		} else {
			log.push(`Bottom gap ${rawBottomGap} was negative; lineHeight will end at the lowest glyph.`);
		}
	}
	const codes = Object.keys(glyphs).map(Number);

	const AGREE = 0.6;      // share of flat glyphs that must agree to call it a uniform shift
	const SNAP_TOL = 1;     // per-glyph snap only for errors this small
	const XHEIGHT = "acemnorsuvwxz";
	const XDESC = "gpqy";   // descenders whose top is the x-height

	/** @param {number} c */
	const bottomOf = c => glyphs[c].yo + glyphs[c].h;
	/** @param {number} c */
	const isFlat = c => {
		const ch = charFromCode(c);
		return /[A-Za-z0-9]/.test(ch)
			&& !descenderChars.includes(ch)
			&& !hangingChars.includes(ch);
	};
	const flat = codes.filter(isFlat);
	if (!flat.length) return;

	// 0. Uniform offset? Move everything once instead of glyph by glyph.
	{
		const bottoms = flat.map(bottomOf);
		const modal = mostCommonValue(bottoms);
		if (modal == null) return; // unreachable: flat is non-empty
		const agree = bottoms.filter(b => b === modal).length / bottoms.length;
		if (agree >= AGREE && modal !== baseline) {
			const d = baseline - modal;
			const highest = Math.min(...codes.map(c => glyphs[c].yo));
			const pct = Math.round(agree * 100);
			if (highest + d === topGap) {
				codes.forEach(c => { glyphs[c].yo += d; });
				log.push(`Shifted all glyphs by ${d} (${pct}% of flat glyphs agreed on bottom ${modal}, base is ${baseline}).`);
			} else if (highest === topGap) {
				log.push(`Base ${baseline} \u2192 ${modal} (${pct}% of flat glyphs end at ${modal}, top already at gap).`);
				baseline = modal;
			} else {
				log.push(`Flat glyphs end at ${modal} but base is ${baseline}, and neither shift nor base change fixes the top edge. Left alone.`);
			}
		}
	}

	// 1. Snap near-misses to the common baseline. Glyphs whose ink hangs well
	// below it (TTF swashes like Venice's Y/f) are classified as hangers rather
	// than moved — moving them would shift real ink. Glyphs far ABOVE the common
	// bottom are still left for review, since those look like bad metrics.
	const commonBottom = mostCommonValue(flat.map(bottomOf));
	if (commonBottom == null) return; // unreachable: flat is non-empty
	let snapped = 0, skipped = 0;
	/** @type {string[]} */
	const newHangers = [];
	flat.forEach(c => {
		const off = commonBottom - bottomOf(c);
		if (off === 0) return;
		if (Math.abs(off) <= SNAP_TOL) { glyphs[c].yo += off; snapped++; }
		else if (bottomOf(c) > commonBottom + SNAP_TOL) {
			const ch = charFromCode(c);
			if (!hangingChars.includes(ch)) newHangers.push(ch);
		} else skipped++;
	});
	if (snapped) log.push(`Snapped ${snapped} glyph(s) to the baseline.`);
	if (newHangers.length) {
		log.push(`Detected ${newHangers.join(", ")} hanging below the baseline. Add to may-hang if intentional — left unchanged.`);
	}
	if (skipped) log.push(`${skipped} flat glyph(s) are far above the baseline and were left for review.`);

	// 2. Descender tops: x-height descenders match x-height; j matches i.
	const letterTop = mostCommonValue(
		codes.filter(c => XHEIGHT.includes(charFromCode(c))).map(c => glyphs[c].yo)
	);
	if (letterTop != null) {
		codes.forEach(c => {
			const ch = charFromCode(c);
			if (!descenderChars.includes(ch)) return;
			if (ch === "j" && glyphs[105]) glyphs[c].yo = glyphs[105].yo;
			else if (XDESC.includes(ch)) glyphs[c].yo = letterTop;
		});
	}

	// 3. Highest glyph to the top gap.
	const highestY = Math.min(...codes.map(c => glyphs[c].yo));
	const shift = topGap - highestY;
	if (shift) {
		codes.forEach(c => { glyphs[c].yo += shift; });
		log.push(`Moved all glyphs by ${shift} to meet the top gap.`);
	}
	baseline = commonBottom + shift;

	// 4. Fit lineHeight (bottomGap >= 0, so the lowest ink always fits).
	const oldLH = lineHeight;
	const maxBottom = Math.max(...codes.map(bottomOf));
	const actualTopGap = Math.min(...codes.map(c => glyphs[c].yo));
	let finalBottomGap = bottomGap;
	// Touches bottom but not top, and the tight lineHeight lands 1px short of a
	// round number (e.g. 14/19 instead of 15/20) — a common 1px-short export.
	// Keep 1px bottom clearance instead of letting descenders touch the edge.
	if (finalBottomGap === 0 && actualTopGap > 0 && maxBottom % 5 === 4) {
		finalBottomGap = 1;
		log.push(`Touches bottom but not top and lineHeight ${maxBottom} is 1px short of ${maxBottom + 1}; added 1px bottom clearance.`);
	}
	lineHeight = maxBottom + finalBottomGap;
	if (lineHeight !== oldLH) log.push(`lineHeight ${oldLH} \u2192 ${lineHeight}.`);

	// Keep the info "size" metadata in sync with the fixed metrics instead of
	// round-tripping a stale value. BMFont's size is the rendered pixel size;
	// across the sample fonts lineHeight is the metric that tracks it most
	// closely (often exactly), so AutoFix writes that to header.size — which
	// buildFntText() uses for the exported info line and the filename pill.
	const oldSize = header.size;
	header.size = lineHeight;
	if (oldSize !== header.size) log.push(`size ${oldSize} \u2192 ${header.size}.`);

	// The gap inputs are one-shot commands: their values are now baked into
	// yoffset/lineHeight, so clear them. Re-derive the applied gaps from the
	// resulting metrics — exactly what a reload would infer from the .fnt —
	// so no invisible state can drift from what gets exported.
	appliedTopGap = Math.min(...codes.map(c => glyphs[c].yo));
	appliedBotGap = lineHeight - maxBottom;
	$input("top").value = "";
	$input("gap").value = "";

	$("fixlog").textContent = log.join(" ") || "Nothing to fix.";
	redrawAll();
	// Auto-fix doubles as Export: keep the .fnt box in sync with the fixed
	// metrics so the result is visible/copyable without an extra click.
	// Copy and Download regenerate on click anyway, so they stay correct even
	// if the box is edited afterwards.
	$textarea("fnt").value = buildFntText();
}

//#endregion

//#region 📤 Export

/**
 * @param {string} tag
 * @param {Record<string, any>} obj
 * @param {string[]} [preferredOrder]
 * @param {string[]} [alwaysQuote] keys that get quotes even without spaces
 * @returns {string}
 */
function formatAttributes(tag, obj, preferredOrder, alwaysQuote) {
	const keys = preferredOrder
		? [...preferredOrder, ...Object.keys(obj).filter(k => !preferredOrder.includes(k))]
		: Object.keys(obj);

	return tag + keys.map(k => {
		const v = obj[k];
		if (v == null || v === "") return null;
		const needsQuotes = (alwaysQuote && alwaysQuote.includes(k)) || /[\s"]/.test(String(v));
		return " " + k + "=" +
			(needsQuotes ? `"${String(v).replace(/"/g, "")}"` : v);
	}).filter(Boolean).join("");
}

function buildFntText() {
	const info = { ...extraInfoAttrs, face: header.face, size: header.size };
	const pages = pageLines.length
		? pageLines
		: [`page id=0 file="${header.pageFile}"`];
	const common = {
		...extraCommonAttrs,
		lineHeight,
		base: baseline,
		scaleW: header.scaleW,
		scaleH: header.scaleH,
		pages: pages.length,
	};

	let out =
		formatAttributes("info", info, ["face", "size"], ["face"]) + "\n" +
		formatAttributes("common", common, ["lineHeight", "base", "scaleW", "scaleH", "pages"]) + "\n";

	pages.forEach(p => { out += p + "\n"; });

	const codes = Object.keys(glyphs).map(Number).sort((a, b) => a - b);
	// Align each field to the widest value actually present, like the source
	// .fnt: numbers are left-aligned (trailing padding) and fields are joined
	// by a single space. No arbitrary fixed widths, no right-aligned columns.
	/** @type {Array<[string, keyof Glyph]>} */
	const metrics = [
		["x", "x"], ["y", "y"], ["width", "w"], ["height", "h"],
		["xoffset", "xo"], ["yoffset", "yo"], ["xadvance", "xa"],
	];
	/** @type {Record<string, number>} */
	const widths = {};
	/** @param {string} key @param {number} value */
	const grow = (key, value) => {
		widths[key] = Math.max(widths[key] || 0, String(value).length);
	};
	for (const n of codes) {
		grow("id", n);
		for (const [key, prop] of metrics) grow(key, glyphs[n][prop]);
	}
	/** @param {string} key @param {number} value */
	const cell = (key, value) =>
		`${key}=${String(value).padEnd(widths[key] || 0)}`;

	out += `chars count=${codes.length}\n`;
	codes.forEach(n => {
		const g = glyphs[n];
		const letter = n === 32 ? "space" : charFromCode(n);
		out +=
			`char ${cell("id", n)} ` +
			metrics.map(([key, prop]) => cell(key, g[prop])).join(" ") +
			` page=0 chnl=0 letter="${letter}"\n`;
	});

	if (kerningLines.length) {
		out += `kernings count=${kerningLines.length}\n`;
		kerningLines.forEach(k => { out += k + "\n"; });
	}
	return out;
}

//#endregion

//#region 🔍 Parser

/**
 * @param {string} text
 * @param {string|null} basePath
 * @param {boolean} [skipImageLoad]
 * @returns {boolean}
 */
function parseFnt(text, basePath, skipImageLoad) {
	clearFixLog();
	$("hint").textContent = "";
	/** @type {CharMap} */
	const parsedGlyphs = {};
	const h = { ...header };
	// Keep the source .fnt name: it is often more distinguishing than `face`
	// (several demos share a face but differ by Fix/Orig/Regen in the filename).
	h.file = basePath ? basePath.replace(/^.*\//, "") : "";
	let parsedLineHeight = lineHeight;
	let parsedBaseline = baseline;

	/** @param {string} line @param {string} key @returns {string|null} */
	const getAttr = (line, key) => {
		const m = line.match(new RegExp("\\b" + key + '="?([^"\\s]*)"?'));
		return m ? m[1] : null;
	};

	/** @param {string} line @returns {Record<string,string>} */
	const parseAllAttrs = line => {
		/** @type {Record<string,string>} */
		const o = {};
		for (const m of line.matchAll(/(\w+)=("([^"]*)"|[^\s]+)/g)) {
			o[m[1]] = m[3] != null ? m[3] : m[2];
		}
		return o;
	};

	/** @type {Record<string,string>} */ const info = {};
	/** @type {Record<string,string>} */ const common = {};
	/** @type {string[]} */ const pages = [];
	/** @type {string[]} */ const kernings = [];

	text.split(/\r?\n/).forEach(rawLine => {
		const line = rawLine.trim();
		if (!line) return;

		if (/^char /.test(line)) {
			const id = Number(getAttr(line, "id"));
			parsedGlyphs[id] = {
				x: Number(getAttr(line, "x")),
				y: Number(getAttr(line, "y")),
				w: Number(getAttr(line, "width")),
				h: Number(getAttr(line, "height")),
				xo: Number(getAttr(line, "xoffset")),
				yo: Number(getAttr(line, "yoffset")),
				xa: Number(getAttr(line, "xadvance")),
			};
		} else if (/^common /.test(line)) {
			const a = parseAllAttrs(line);
			parsedLineHeight = +a.lineHeight;
			parsedBaseline = +a.base;
			h.scaleW = +a.scaleW;
			h.scaleH = +a.scaleH;
			Object.assign(common, a);
		} else if (/^info /.test(line)) {
			const a = parseAllAttrs(line);
			h.face = a.face || h.face;
			h.size = +a.size || h.size;
			Object.assign(info, a);
		} else if (/^page /.test(line)) {
			const a = parseAllAttrs(line);
			h.pageFile = a.file || h.pageFile;
			pages.push(line);
		} else if (/^kerning /.test(line)) {
			kernings.push(line);
		}
	});

	if (!Object.keys(parsedGlyphs).length) return false;

	glyphs = parsedGlyphs;
	lineHeight = parsedLineHeight;
	baseline = parsedBaseline;
	// The .fnt has no gap fields — the gaps are implicit in the metrics. Adopt
	// the loaded font's own spacing as the target so "Top edge aligned" and
	// "Line height fits" don't report false failures on load. Nudging a glyph
	// after load still breaks the corresponding check.
	{
		const codes = Object.keys(parsedGlyphs).map(Number);
		appliedTopGap = Math.min(...codes.map(c => parsedGlyphs[c].yo));
		appliedBotGap = parsedLineHeight -
			Math.max(...codes.map(c => parsedGlyphs[c].yo + parsedGlyphs[c].h));
	}
	$input("top").value = "";
	$input("gap").value = "";
	header = h;
	extraInfoAttrs = info;
	extraCommonAttrs = common;
	pageLines = pages;
	kerningLines = kernings;

	selectedCode = glyphs[65] ? 65 : Number(Object.keys(glyphs)[0]);

	invalidateInkCache();
	if (header.pageFile && !skipImageLoad) {
		const dir = basePath ? basePath.replace(/[^/]*$/, "") : "";
		atlasImage.onload = () => { invalidateInkCache(); redrawAll(); };
		atlasImage.src = dir + header.pageFile;
	} else {
		redrawAll();
	}
	return true;
}

//#endregion

//#region ⚡ Event Handlers

/**
 * Editors that mutate a single glyph field or the baseline/lineHeight.
 * @param {string} id
 * @param {(v:number) => void} applyFn
 */
function bindNumericInput(id, applyFn) {
	$input(id).oninput = event => {
		if (!hasGlyphs()) return;
		const target = /** @type {HTMLInputElement} */ (event.target);
		applyFn(+target.value);
		redrawAll();
	};
}

bindNumericInput("iyo", v => { glyphs[selectedCode].yo = v; });
bindNumericInput("ixo", v => { glyphs[selectedCode].xo = v; });
bindNumericInput("ixa", v => { glyphs[selectedCode].xa = v; });
bindNumericInput("ibase", v => { baseline = v; });
bindNumericInput("ilh", v => { lineHeight = v; });

// Bulk-shift Δy over a glyph group. The `desc` / `nodesc` filters read
// the live #dset value, so they stay consistent with the checks.
/** @type {Record<string, (ch:string) => boolean>} */
const glyphGroups = {
	all: () => true,
	up: ch => /[A-Z]/.test(ch),
	low: ch => /[a-z]/.test(ch),
	desc: ch => $input("dset").value.includes(ch),
	nodesc: ch => /[a-z]/.test(ch) && !$input("dset").value.includes(ch),
	dig: ch => /[0-9]/.test(ch),
	pun: ch => /[^A-Za-z0-9 ]/.test(ch),
};

$("apply").onclick = () => {
	if (!hasGlyphs()) return;
	const filter = glyphGroups[$input("grp").value];
	const delta = Number($input("dy").value);
	for (const codeStr of Object.keys(glyphs)) {
		if (filter(charFromCode(Number(codeStr)))) {
			glyphs[Number(codeStr)].yo += delta;
		}
	}
	redrawAll();
};

$("fix").onclick = autoFix;
$input("dset").oninput = redrawAll;
$input("hangset").oninput = redrawAll;
$input("top").oninput = runChecks;
$input("gap").oninput = runChecks;

$("theme").onclick = () => {
	const root = document.documentElement;
	const dark = root.dataset.theme
		? root.dataset.theme === "dark"
		: matchMedia("(prefers-color-scheme:dark)").matches;
	const next = dark ? "light" : "dark";
	root.dataset.theme = next;
	try { localStorage.setItem("theme", next); } catch (e) { }
	redrawAll();
};

// Click on the atlas to pick a glyph.
const atlasCanvas = $canvas("atlas");
atlasCanvas.onclick = /** @param {MouseEvent} event */ event => {
	if (!hasGlyphs()) return;
	const rect = atlasCanvas.getBoundingClientRect();
	const px = (event.clientX - rect.left) / rect.width * header.scaleW;
	const py = (event.clientY - rect.top) / rect.height * header.scaleH;

	const hitCode = Object.keys(glyphs).map(Number).find(code => {
		const g = glyphs[code];
		return px >= g.x && px < g.x + g.w
			&& py >= g.y && py < g.y + g.h;
	});
	if (hitCode != null) {
		selectedCode = hitCode;
		redrawAll();
	}
};

// Keyboard: plain arrows nudge the selected glyph (xoffset/yoffset),
// Mod (Ctrl/Cmd) + arrows select a glyph instead.
addEventListener("keydown", event => {
	const target = /** @type {HTMLElement} */ (event.target);
	const inField = /INPUT|TEXTAREA|SELECT/.test(target.tagName);
	if (inField || !hasGlyphs()) return;

	const codes = Object.keys(glyphs).map(Number);
	const idx = codes.indexOf(selectedCode);
	const mod = event.ctrlKey || event.metaKey;
	const step = event.shiftKey ? 10 : 1;
	const g = glyphs[selectedCode];

	if (mod) {
		// Selection / navigation.
		if (event.key === "ArrowRight") {
			selectedCode = codes[Math.min(codes.length - 1, idx + 1)];
		} else if (event.key === "ArrowLeft") {
			selectedCode = codes[Math.max(0, idx - 1)];
		} else if (event.key === "ArrowUp") {
			selectedCode = codes[0];
		} else if (event.key === "ArrowDown") {
			selectedCode = codes[codes.length - 1];
		} else {
			return;
		}
	} else {
		// Nudge in glyph space: up/left negative, down/right positive.
		if (event.key === "ArrowUp") {
			g.yo -= step;
		} else if (event.key === "ArrowDown") {
			g.yo += step;
		} else if (event.key === "ArrowLeft") {
			g.xo -= step;
		} else if (event.key === "ArrowRight") {
			g.xo += step;
		} else {
			return;
		}
	}
	event.preventDefault();
	redrawAll();
});

//#endregion

//#region 💾 File I/O

$("exp").onclick = () => { $textarea("fnt").value = buildFntText(); };

$("cp").onclick = () => {
	const fnt = $textarea("fnt");
	fnt.value = buildFntText();
	try { navigator.clipboard.writeText(fnt.value); }
	catch { fnt.select(); }
};

$("dl").onclick = () => {
	if (!hasGlyphs()) return;
	const fnt = $textarea("fnt");
	fnt.value = buildFntText();
	const a = document.createElement("a");
	a.href = URL.createObjectURL(new Blob([fnt.value], { type: "text/plain" }));
	a.download = ((header.face || "font").replace(/[^\w.-]+/g, "_") || "font") + ".fnt";
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

$("load").onclick = () => { clearFixLog(); parseFnt($textarea("fnt").value, null, false); };

// Drag-and-drop / open-both-together
/** @type {string|null} */ let pendingFnt = null;
/** @type {File|null} */ let pendingPng = null;

/** @param {File} file @returns {Promise<void>} */
const loadImage = file => new Promise(resolve => {
	atlasImage.onload = () => {
		invalidateInkCache();
		header.scaleW = atlasImage.width;
		header.scaleH = atlasImage.height;
		resolve();
	};
	atlasImage.src = URL.createObjectURL(file);
});

/** @param {FileList|File[]|null} list */
async function openFiles(list) {
	const files = [...(list || [])];
	const fnt = files.find(f => /\.(fnt|txt)$/i.test(f.name));
	const png = files.find(f => /\.png$/i.test(f.name) || f.type === "image/png");

	if (fnt) pendingFnt = await fnt.text();
	if (png) { pendingPng = png; await loadImage(png); }

	atlasImage.onload = () => { invalidateInkCache(); redrawAll(); };

	if (pendingFnt != null && pendingPng) {
		$textarea("fnt").value = pendingFnt;
		if (parseFnt(pendingFnt, fnt ? fnt.name : null, true)) {
			header.scaleW = atlasImage.width;
			header.scaleH = atlasImage.height;
			redrawAll();
			$("hint").textContent = `Loaded ${fnt ? fnt.name : ".fnt"} + ${pendingPng.name}.`;
		} else {
			$("hint").textContent = "Could not parse .fnt.";
		}
	} else if (pendingFnt != null) {
		$textarea("fnt").value = pendingFnt;
		if (parseFnt(pendingFnt, fnt ? fnt.name : null, true)) {
			$("hint").textContent = "Loaded .fnt. Now add the matching .png (or drop/open both together).";
		} else {
			$("hint").textContent = "Could not parse .fnt.";
		}
	} else if (pendingPng) {
		$("hint").textContent = `Loaded ${pendingPng.name}. Now add the matching .fnt.`;
	}
}

$("open").onclick = () => { clearFixLog(); $input("files").click(); };
$input("files").onchange = e => {
	const input = /** @type {HTMLInputElement} */ (e.currentTarget);
	openFiles(input.files);
	input.value = "";
};

addEventListener("dragover", e => {
	if (e.dataTransfer && [...e.dataTransfer.types || []].includes("Files")) e.preventDefault();
});
addEventListener("drop", e => {
	if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
		e.preventDefault();
		openFiles(e.dataTransfer.files);
	}
});

$textarea("fnt").addEventListener("paste", () => setTimeout(() => {
	parseFnt($textarea("fnt").value, null, false);
}));

//#endregion

//#region 🎮 Demos

/** @param {string} path @param {string} displayName */
async function loadDemo(path, displayName) {
	clearFixLog();
	try {
		const response = await fetch(path);
		if (!response.ok) throw response.status;
		const text = await response.text();
		$textarea("fnt").value = text;
		if (parseFnt(text, path, false)) {
			$("hint").textContent = `Loaded demo ${displayName}.`;
		} else {
			$("hint").textContent = `Could not parse demo ${displayName}.`;
		}
	} catch (err) {
		console.error("Failed to load demo", path, err);
		$("hint").textContent =
			`Could not load demo ${displayName}. If opened as a local file, ` +
			`use a local server or Open .fnt + .png\u2026.`;
	}
}

const demos = $select("demos");
demos.onchange = () => {
	const option = demos.options[demos.selectedIndex];
	if (!option.value) return;
	loadDemo(option.value, option.text);
	demos.value = "";
};

//#endregion

//#region 🚀 Boot

atlasImage.onload = () => { invalidateInkCache(); redrawAll(); };
redrawAll();

//#endregion