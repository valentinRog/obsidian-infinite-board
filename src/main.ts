import {
	App,
	ItemView,
	Plugin,
	PluginSettingTab,
	Setting,
	WorkspaceLeaf,
} from 'obsidian';

const VIEW_TYPE = 'infinite-canvas-view';

type Point = { x: number; y: number; pressure: number };
type Vec2 = { x: number; y: number };

interface InfiniteCanvasSettings {
	strokeWidth: number;
}

const DEFAULT_SETTINGS: InfiniteCanvasSettings = {
	strokeWidth: 3.5,
};

function get2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
	const ctx: CanvasRenderingContext2D | null = canvas.getContext('2d');
	if (!ctx) throw new Error("Impossible d'obtenir un contexte 2D");
	return ctx;
}

export default class InfiniteCanvasPlugin extends Plugin {
	settings: InfiniteCanvasSettings = { ...DEFAULT_SETTINGS };

	async onload(): Promise<void> {
		await this.loadSettings();

		this.registerView(
			VIEW_TYPE,
			(leaf: WorkspaceLeaf) => new InfiniteCanvasView(leaf, this),
		);

		this.addRibbonIcon('pencil', 'Infinite canvas', () => {
			void this.activateView();
		});

		this.addCommand({
			id: 'open-infinite-canvas',
			name: 'Ouvrir le canvas infini',
			callback: () => {
				void this.activateView();
			},
		});

		this.addSettingTab(new InfiniteCanvasSettingTab(this.app, this));
	}

	onunload(): void {}

	async loadSettings(): Promise<void> {
		const loaded: unknown = await this.loadData();
		if (loaded && typeof loaded === 'object') {
			this.settings = Object.assign(
				{},
				DEFAULT_SETTINGS,
				loaded as Partial<InfiniteCanvasSettings>,
			);
		} else {
			this.settings = { ...DEFAULT_SETTINGS };
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.refreshOpenViews();
	}

	private refreshOpenViews(): void {
		const leaves: WorkspaceLeaf[] = this.app.workspace.getLeavesOfType(VIEW_TYPE);
		for (const leaf of leaves) {
			if (leaf.view instanceof InfiniteCanvasView) {
				leaf.view.refreshSettings();
			}
		}
	}

	private async activateView(): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null =
			workspace.getLeavesOfType(VIEW_TYPE)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getLeaf(true);
			await leaf.setViewState({ type: VIEW_TYPE, active: true });
		}
		await workspace.revealLeaf(leaf);
	}
}

class InfiniteCanvasSettingTab extends PluginSettingTab {
	plugin: InfiniteCanvasPlugin;

	constructor(app: App, plugin: InfiniteCanvasPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName('Épaisseur du trait')
			.setDesc(
				'Définit l’épaisseur maximale du trait en fonction de la pression du stylet.',
			)
			.addSlider((slider) =>
				slider
					.setLimits(0.5, 20, 0.5)
					.setValue(this.plugin.settings.strokeWidth)
					.setDynamicTooltip()
					.onChange(async (value: number) => {
						this.plugin.settings.strokeWidth = value;
						await this.plugin.saveSettings();
					}),
			)
			.addExtraButton((btn) =>
				btn
					.setIcon('rotate-ccw')
					.setTooltip('Réinitialiser par défaut')
					.onClick(async () => {
						this.plugin.settings.strokeWidth =
							DEFAULT_SETTINGS.strokeWidth;
						await this.plugin.saveSettings();
						this.display();
					}),
			);
	}
}

class InfiniteCanvasView extends ItemView {
	private plugin: InfiniteCanvasPlugin;
	private canvas!: HTMLCanvasElement;
	private ctx!: CanvasRenderingContext2D;
	private container!: HTMLElement;

	private cache!: HTMLCanvasElement;
	private cacheCtx!: CanvasRenderingContext2D;
	private cacheMinX = 0;
	private cacheMinY = 0;
	private cacheW = 0;
	private cacheH = 0;

	private strokes: Point[][] = [];
	private current: Point[] | null = null;

	// Dernière position connue du pointeur, en coordonnées locales CSS.
	private hoverPos: Vec2 | null = null;
	private smoothedPressure = 0.5;

	private offsetX = 0;
	private offsetY = 0;

	// Pan au clic molette maintenu
	private isPanning = false;
	private panPrevX = 0;
	private panPrevY = 0;

	private activePointerId: number | null = null;
	private activePointerType: string | null = null;

	private isDrawing = false;
	private isEraserPointerActive = false;
	private eraserRadius = 14;
	private rafId: number | null = null;
	private dpr = 1;

	private rectLeft = 0;
	private rectTop = 0;

	private strokeColor = '#e0e0e0';
	private minorGridColor = 'rgba(255, 255, 255, 0.04)';
	private majorGridColor = 'rgba(255, 255, 255, 0.08)';

	constructor(leaf: WorkspaceLeaf, plugin: InfiniteCanvasPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Infinite canvas';
	}

	getIcon(): string {
		return 'pencil';
	}

	public refreshSettings(): void {
		this.syncThemeColors();
		this.rebuildCacheFromStrokes();
		this.scheduleRedraw();
	}

	private isDarkTheme(style: CSSStyleDeclaration): boolean {
		if (document.body.hasClass('theme-dark')) return true;
		if (document.body.hasClass('theme-light')) return false;
		const bg: string = style.getPropertyValue('--background-primary').trim();
		const match: RegExpMatchArray | null = bg.match(
			/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i,
		);
		if (match && match[1] && match[2] && match[3]) {
			const r: number = Number(match[1]);
			const g: number = Number(match[2]);
			const b: number = Number(match[3]);
			const lum: number = 0.2126 * r + 0.7152 * g + 0.0722 * b;
			return lum < 128;
		}
		return true;
	}

	private syncThemeColors(): void {
		const style: CSSStyleDeclaration = getComputedStyle(document.body);
		const color: string = style.getPropertyValue('--text-normal').trim();
		this.strokeColor = color.length > 0 ? color : '#e0e0e0';

		if (this.isDarkTheme(style)) {
			this.minorGridColor = 'rgba(255, 255, 255, 0.04)';
			this.majorGridColor = 'rgba(255, 255, 255, 0.08)';
		} else {
			this.minorGridColor = 'rgba(0, 0, 0, 0.05)';
			this.majorGridColor = 'rgba(0, 0, 0, 0.1)';
		}
	}

	private getLineWidth(pressure: number): number {
		const clamped: number = Math.max(0.05, Math.min(1, pressure));
		const softCurve: number = Math.pow(clamped, 0.92);
		const minWidth = 0.75;
		return minWidth + softCurve * this.plugin.settings.strokeWidth * 0.95;
	}

	private getAverageLineWidth(): number {
		const steps = 20;
		let sum = 0;
		for (let i = 0; i <= steps; i++) {
			const p: number = i / steps;
			sum += this.getLineWidth(p);
		}
		return sum / (steps + 1);
	}

	private smoothPressure(rawPressure: number, isStart = false): number {
		const target: number = rawPressure > 0 ? rawPressure : 0.5;
		if (isStart) {
			this.smoothedPressure = target;
			return target;
		}
		const alpha = 0.35;
		this.smoothedPressure =
			this.smoothedPressure + alpha * (target - this.smoothedPressure);
		return this.smoothedPressure;
	}

	private isEraserEngaged(): boolean {
		return this.isEraserPointerActive;
	}

	private syncEraserVisualState(): void {
		if (this.isEraserEngaged()) {
			this.canvas.addClass('erasing');
		} else {
			this.canvas.removeClass('erasing');
		}
	}

	private resetPointerState(): void {
		this.isDrawing = false;
		this.isEraserPointerActive = false;
		this.isPanning = false;
		this.current = null;
		this.hoverPos = null;
		this.activePointerId = null;
		this.activePointerType = null;
		this.canvas.removeClass('panning');
		this.canvas.removeClass('erasing');
	}

	async onOpen(): Promise<void> {
		this.container = this.contentEl;
		this.container.empty();
		this.container.addClass('infinite-canvas-container');

		this.canvas = this.container.createEl('canvas');
		this.canvas.addClass('infinite-canvas');
		// Curseur CSS natif personnalisé : petit point blanc avec contour sombre.
		// Le point suit le pointeur matériel, sans être dessiné dans le canvas.
		const cursorSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="3.5" fill="white" stroke="#202020" stroke-width="1.5"/></svg>'; 
		this.canvas.style.cursor = `url("data:image/svg+xml,${encodeURIComponent(cursorSvg)}") 6 6, crosshair`;
		this.ctx = get2dContext(this.canvas);

		this.syncThemeColors();

		this.dpr = window.devicePixelRatio || 1;
		this.initCache();

		const ro = new ResizeObserver(() => {
			this.resize();
		});
		ro.observe(this.container);
		this.register(() => {
			ro.disconnect();
		});

		this.registerEvent(
			this.app.workspace.on('css-change', () => {
				this.syncThemeColors();
				this.rebuildCacheFromStrokes();
				this.scheduleRedraw();
			}),
		);

		this.registerDomEvent(window, 'blur', () => {
			this.resetPointerState();
			this.scheduleRedraw();
		});

		this.scheduleResize();

		this.registerDomEvent(this.canvas, 'pointerdown', this.onPointerDown);
		this.registerDomEvent(this.canvas, 'pointermove', this.onPointerMove);
		this.registerDomEvent(this.canvas, 'pointerup', this.onPointerUp);
		this.registerDomEvent(this.canvas, 'pointercancel', () => {
			this.resetPointerState();
			this.scheduleRedraw();
		});
		this.registerDomEvent(this.canvas, 'pointerleave', (e: PointerEvent) => {
			if (
				this.activePointerId === e.pointerId &&
				!this.safeHasPointerCapture(e.pointerId)
			) {
				this.onPointerUp(e);
			}
			if (this.activePointerId === null) {
				this.hoverPos = null;
						this.isEraserPointerActive = false;
				this.syncEraserVisualState();
				this.scheduleRedraw();
			}
		});

		this.registerDomEvent(this.canvas, 'mousedown', (e: MouseEvent) => {
			if (e.button === 1) e.preventDefault();
		});
		this.registerDomEvent(this.canvas, 'auxclick', (e: MouseEvent) => {
			e.preventDefault();
		});
		this.registerDomEvent(this.canvas, 'contextmenu', (e: MouseEvent) => {
			e.preventDefault();
		});

		// Raccourci pour effacer tout le canvas. La gomme locale est exclusivement
		// commandée par le bouton du stylet (aucun raccourci clavier).
		this.registerDomEvent(window, 'keydown', (e: KeyboardEvent) => {
			if (this.app.workspace.activeLeaf?.view !== this) return;
			const target = e.target;
			if (
				target instanceof HTMLInputElement ||
				target instanceof HTMLTextAreaElement ||
				target instanceof HTMLSelectElement ||
				(target instanceof HTMLElement && target.isContentEditable)
			) return;
			if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c') {
				e.preventDefault();
				this.clearAll();
			}
		});

		this.canvas.tabIndex = 0;
		this.canvas.focus({ preventScroll: true });
	}

	async onClose(): Promise<void> {
		if (this.rafId !== null) {
			window.cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
	}

	private scheduleResize(): void {
		const raf: number = window.requestAnimationFrame(() => {
			this.resize();
		});
		const timeout: number = window.setTimeout(() => {
			this.resize();
		}, 50);
		this.register(() => {
			window.cancelAnimationFrame(raf);
			window.clearTimeout(timeout);
		});
	}

	private makeCache(w: number, h: number): HTMLCanvasElement {
		const c: HTMLCanvasElement = createEl('canvas');
		c.width = Math.max(1, Math.ceil(w * this.dpr));
		c.height = Math.max(1, Math.ceil(h * this.dpr));
		return c;
	}

	private initCache(): void {
		const size = 1500;
		this.cacheMinX = -size / 2;
		this.cacheMinY = -size / 2;
		this.cacheW = size;
		this.cacheH = size;
		this.cache = this.makeCache(size, size);
		this.cacheCtx = get2dContext(this.cache);
	}

	private ensureCacheCovers(
		minX: number,
		minY: number,
		maxX: number,
		maxY: number,
	): void {
		const pad = 500;
		const needMinX: number = Math.min(this.cacheMinX, minX - pad);
		const needMinY: number = Math.min(this.cacheMinY, minY - pad);
		const needMaxX: number = Math.max(this.cacheMinX + this.cacheW, maxX + pad);
		const needMaxY: number = Math.max(this.cacheMinY + this.cacheH, maxY + pad);

		const cacheMaxX: number = this.cacheMinX + this.cacheW;
		const cacheMaxY: number = this.cacheMinY + this.cacheH;

		if (
			needMinX === this.cacheMinX &&
			needMinY === this.cacheMinY &&
			needMaxX === cacheMaxX &&
			needMaxY === cacheMaxY
		) {
			return;
		}

		const newW: number = needMaxX - needMinX;
		const newH: number = needMaxY - needMinY;

		const newCache: HTMLCanvasElement = this.makeCache(newW, newH);
		const newCtx: CanvasRenderingContext2D = get2dContext(newCache);

		newCtx.drawImage(
			this.cache,
			(this.cacheMinX - needMinX) * this.dpr,
			(this.cacheMinY - needMinY) * this.dpr,
		);

		this.cache = newCache;
		this.cacheCtx = newCtx;
		this.cacheMinX = needMinX;
		this.cacheMinY = needMinY;
		this.cacheW = newW;
		this.cacheH = newH;
	}

	private rebuildCacheFromStrokes(): void {
		this.initCache();
		if (this.strokes.length === 0) return;

		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;

		for (const s of this.strokes) {
			for (const p of s) {
				if (p.x < minX) minX = p.x;
				if (p.y < minY) minY = p.y;
				if (p.x > maxX) maxX = p.x;
				if (p.y > maxY) maxY = p.y;
			}
		}

		const margin: number = Math.max(12, this.plugin.settings.strokeWidth + 8);
		this.ensureCacheCovers(
			minX - margin,
			minY - margin,
			maxX + margin,
			maxY + margin,
		);

		for (const s of this.strokes) {
			this.drawStrokeIntoCache(s);
		}
	}

	private drawStrokeIntoCache(points: readonly Point[]): void {
		const ctx: CanvasRenderingContext2D = this.cacheCtx;
		ctx.setTransform(
			this.dpr,
			0,
			0,
			this.dpr,
			-this.cacheMinX * this.dpr,
			-this.cacheMinY * this.dpr,
		);
		this.renderStroke(ctx, points);
	}

	private spacePoints(points: readonly Point[], minSpacing = 2.0): Point[] {
		if (points.length === 0) return [];
		const first: Point | undefined = points[0];
		if (!first) return [];

		const spaced: Point[] = [{ x: first.x, y: first.y, pressure: first.pressure }];
		for (let i = 1; i < points.length; i++) {
			const p: Point | undefined = points[i];
			const prev: Point | undefined = spaced[spaced.length - 1];
			if (!p || !prev) continue;
			if (Math.hypot(p.x - prev.x, p.y - prev.y) >= minSpacing) {
				spaced.push({ x: p.x, y: p.y, pressure: p.pressure });
			}
		}

		const lastRaw: Point | undefined = points[points.length - 1];
		const lastSpaced: Point | undefined = spaced[spaced.length - 1];
		if (
			lastRaw &&
			lastSpaced &&
			Math.hypot(lastRaw.x - lastSpaced.x, lastRaw.y - lastSpaced.y) > 0.25
		) {
			spaced.push({
				x: lastRaw.x,
				y: lastRaw.y,
				pressure: lastRaw.pressure,
			});
		}

		return spaced;
	}

	private buildXournalSamples(points: readonly Point[]): Point[] {
		const spaced: Point[] = this.spacePoints(points, 2.0);
		const len: number = spaced.length;
		if (len === 0) return [];

		const first: Point | undefined = spaced[0];
		if (!first) return [];
		if (len === 1) {
			return [{ x: first.x, y: first.y, pressure: first.pressure * 0.85 }];
		}

		const last: Point | undefined = spaced[len - 1];
		if (!last) {
			return [{ x: first.x, y: first.y, pressure: first.pressure }];
		}

		const rawSamples: Point[] = [];
		if (len === 2) {
			rawSamples.push(
				{ x: first.x, y: first.y, pressure: first.pressure },
				{
					x: (first.x + last.x) / 2,
					y: (first.y + last.y) / 2,
					pressure: (first.pressure + last.pressure) / 2,
				},
				{ x: last.x, y: last.y, pressure: last.pressure },
			);
		} else {
			rawSamples.push({ x: first.x, y: first.y, pressure: first.pressure });
			for (let i = 1; i < len - 1; i++) {
				const prev: Point | undefined = spaced[i - 1];
				const curr: Point | undefined = spaced[i];
				const next: Point | undefined = spaced[i + 1];
				if (!prev || !curr || !next) continue;

				const mid1x: number = (prev.x + curr.x) / 2;
				const mid1y: number = (prev.y + curr.y) / 2;
				const mid2x: number = (curr.x + next.x) / 2;
				const mid2y: number = (curr.y + next.y) / 2;

				const pStart: number = (prev.pressure + curr.pressure) / 2;
				const pEnd: number = (curr.pressure + next.pressure) / 2;

				const steps = 3;
				for (let s = 0; s < steps; s++) {
					const t: number = s / steps;
					const inv: number = 1 - t;
					const x: number =
						inv * inv * mid1x + 2 * inv * t * curr.x + t * t * mid2x;
					const y: number =
						inv * inv * mid1y + 2 * inv * t * curr.y + t * t * mid2y;
					const pressure: number = inv * pStart + t * pEnd;
					rawSamples.push({ x, y, pressure });
				}
			}
			rawSamples.push({ x: last.x, y: last.y, pressure: last.pressure });
		}

		const total: number = rawSamples.length;
		const taperCount: number = Math.min(3, Math.floor(total / 4));
		return rawSamples.map((pt: Point, idx: number): Point => {
			let factor = 1;
			if (taperCount > 0 && idx < taperCount) {
				const ratio: number = (idx + 1) / (taperCount + 1);
				factor = Math.min(factor, 0.7 + 0.3 * ratio);
			}
			if (taperCount > 0 && idx >= total - taperCount) {
				const distFromEnd: number = total - idx;
				const ratio: number = distFromEnd / (taperCount + 1);
				factor = Math.min(factor, 0.7 + 0.3 * ratio);
			}
			return {
				x: pt.x,
				y: pt.y,
				pressure: pt.pressure * factor,
			};
		});
	}

	private renderStroke(ctx: CanvasRenderingContext2D, points: readonly Point[]): void {
		if (points.length === 0) return;

		ctx.save();
		ctx.fillStyle = this.strokeColor;
		ctx.strokeStyle = this.strokeColor;

		if (points.length === 1) {
			const p: Point | undefined = points[0];
			if (p) {
				ctx.beginPath();
				ctx.arc(p.x, p.y, this.getLineWidth(p.pressure) / 2, 0, Math.PI * 2);
				ctx.fill();
			}
			ctx.restore();
			return;
		}

		const samples: Point[] = this.buildXournalSamples(points);
		const leftPts: Vec2[] = [];
		const rightPts: Vec2[] = [];

		for (let i = 0; i < samples.length; i++) {
			const curr: Point | undefined = samples[i];
			const prev: Point | undefined = samples[Math.max(0, i - 1)];
			const next: Point | undefined = samples[Math.min(samples.length - 1, i + 1)];
			if (!curr || !prev || !next) continue;

			let dx: number = next.x - prev.x;
			let dy: number = next.y - prev.y;
			const len: number = Math.hypot(dx, dy);
			if (len < 1e-4) continue;

			dx /= len;
			dy /= len;

			const nx: number = -dy;
			const ny: number = dx;
			const radius: number = Math.max(0.35, this.getLineWidth(curr.pressure) / 2);

			leftPts.push({ x: curr.x + nx * radius, y: curr.y + ny * radius });
			rightPts.push({ x: curr.x - nx * radius, y: curr.y - ny * radius });
		}

		const firstSample: Point | undefined = samples[0];
		const lastSample: Point | undefined = samples[samples.length - 1];
		const leftFirst: Vec2 | undefined = leftPts[0];
		const rightFirst: Vec2 | undefined = rightPts[0];
		const leftLast: Vec2 | undefined = leftPts[leftPts.length - 1];
		const rightLast: Vec2 | undefined = rightPts[rightPts.length - 1];

		if (
			leftPts.length < 2 ||
			!firstSample ||
			!lastSample ||
			!leftFirst ||
			!rightFirst ||
			!leftLast ||
			!rightLast
		) {
			if (firstSample) {
				ctx.beginPath();
				ctx.arc(
					firstSample.x,
					firstSample.y,
					this.getLineWidth(firstSample.pressure) / 2,
					0,
					Math.PI * 2,
				);
				ctx.fill();
			}
			ctx.restore();
			return;
		}

		const startR: number = Math.max(0.35, this.getLineWidth(firstSample.pressure) / 2);
		const endR: number = Math.max(0.35, this.getLineWidth(lastSample.pressure) / 2);

		ctx.beginPath();
		ctx.moveTo(leftFirst.x, leftFirst.y);

		for (let i = 1; i < leftPts.length; i++) {
			const lp: Vec2 | undefined = leftPts[i];
			if (lp) ctx.lineTo(lp.x, lp.y);
		}

		const endAngle: number = Math.atan2(
			rightLast.y - lastSample.y,
			rightLast.x - lastSample.x,
		);
		const startEndAngle: number = Math.atan2(
			leftLast.y - lastSample.y,
			leftLast.x - lastSample.x,
		);
		ctx.arc(lastSample.x, lastSample.y, endR, startEndAngle, endAngle, false);

		for (let i = rightPts.length - 1; i >= 0; i--) {
			const rp: Vec2 | undefined = rightPts[i];
			if (rp) ctx.lineTo(rp.x, rp.y);
		}

		const capStart: number = Math.atan2(
			rightFirst.y - firstSample.y,
			rightFirst.x - firstSample.x,
		);
		const capEnd: number = Math.atan2(
			leftFirst.y - firstSample.y,
			leftFirst.x - firstSample.x,
		);
		ctx.arc(firstSample.x, firstSample.y, startR, capStart, capEnd, false);

		ctx.closePath();
		ctx.fill();
		ctx.restore();
	}

	private clearAll(): void {
		this.strokes = [];
		this.current = null;
		this.offsetX = 0;
		this.offsetY = 0;
		this.initCache();
		this.scheduleRedraw();
	}

	private eraseAt(worldX: number, worldY: number): void {
		const r2: number = this.eraserRadius * this.eraserRadius;
		const initialLen: number = this.strokes.length;

		this.strokes = this.strokes.filter((stroke: Point[]) => {
			for (let i = 0; i < stroke.length; i++) {
				const p: Point | undefined = stroke[i];
				if (!p) continue;
				const dx: number = p.x - worldX;
				const dy: number = p.y - worldY;
				if (dx * dx + dy * dy <= r2) return false;
				if (i > 0) {
					const prev: Point | undefined = stroke[i - 1];
					if (
						prev &&
						this.distToSegmentSquared(
							worldX,
							worldY,
							prev.x,
							prev.y,
							p.x,
							p.y,
						) <= r2
					) {
						return false;
					}
				}
			}
			return true;
		});

		if (this.strokes.length !== initialLen) {
			this.rebuildCacheFromStrokes();
		}
	}

	private distToSegmentSquared(
		px: number,
		py: number,
		x1: number,
		y1: number,
		x2: number,
		y2: number,
	): number {
		const l2: number = (x2 - x1) ** 2 + (y2 - y1) ** 2;
		if (l2 === 0) return (px - x1) ** 2 + (py - y1) ** 2;
		let t: number = ((px - x1) * (x2 - x1) + (py - y1) * (y2 - y1)) / l2;
		t = Math.max(0, Math.min(1, t));
		const projX: number = x1 + t * (x2 - x1);
		const projY: number = y1 + t * (y2 - y1);
		return (px - projX) ** 2 + (py - projY) ** 2;
	}

	private resize(): void {
		const rect: DOMRect = this.container.getBoundingClientRect();
		if (rect.width === 0 || rect.height === 0) return;

		const newDpr: number = window.devicePixelRatio || 1;
		const dprChanged: boolean = newDpr !== this.dpr;
		this.dpr = newDpr;

		this.rectLeft = rect.left;
		this.rectTop = rect.top;

		const w: number = Math.max(1, Math.floor(rect.width * this.dpr));
		const h: number = Math.max(1, Math.floor(rect.height * this.dpr));

		if (this.canvas.width !== w || this.canvas.height !== h) {
			this.canvas.width = w;
			this.canvas.height = h;
		}

		if (dprChanged && this.strokes.length > 0) {
			this.rebuildCacheFromStrokes();
		}

		this.scheduleRedraw();
	}

	private updateRect(): void {
		const rect: DOMRect = this.canvas.getBoundingClientRect();
		this.rectLeft = rect.left;
		this.rectTop = rect.top;
	}

	private screenToLocal(clientX: number, clientY: number): Vec2 {
		return {
			x: clientX - this.rectLeft,
			y: clientY - this.rectTop,
		};
	}

	private screenToWorld(
		clientX: number,
		clientY: number,
		pressure: number,
		isStart = false,
	): Point {
		const local: Vec2 = this.screenToLocal(clientX, clientY);
		return {
			x: local.x - this.offsetX,
			y: local.y - this.offsetY,
			pressure: this.smoothPressure(pressure, isStart),
		};
	}

	private isEraserPointerEvent(e: PointerEvent): boolean {
		return (
			e.pointerType === 'eraser' ||
			(e.pointerType === 'pen' &&
				(e.button === 2 || e.button === 5 || (e.buttons & (2 | 32)) !== 0))
		);
	}

	private isIgnoredSecondaryPointer(e: PointerEvent): boolean {
		if (this.activePointerId === null || this.activePointerType === null) {
			return false;
		}
		if (this.activePointerId === e.pointerId) return false;
		if (this.activePointerType === 'pen' && e.pointerType === 'touch') {
			return true;
		}
		return false;
	}

	private getCoalescedPointerEvents(e: PointerEvent): PointerEvent[] {
		const fn: unknown = Reflect.get(e, 'getCoalescedEvents');
		if (typeof fn === 'function') {
			const raw: unknown = Reflect.apply(fn, e, []);
			if (Array.isArray(raw)) {
				const list: PointerEvent[] = [];
				for (const item of raw) {
					if (item instanceof PointerEvent) {
						list.push(item);
					}
				}
				if (list.length > 0) return list;
			}
		}
		return [e];
	}

	private onPointerDown = (e: PointerEvent): void => {
		if (this.isIgnoredSecondaryPointer(e)) return;

		this.updateRect();
		this.hoverPos = this.screenToLocal(e.clientX, e.clientY);
		this.canvas.focus({ preventScroll: true });

		if (e.button === 1) {
			e.preventDefault();
			if (this.isDrawing && this.current && this.current.length > 0) {
				this.commitStroke(this.current);
			}
			this.isDrawing = false;
			this.isEraserPointerActive = false;
			this.current = null;
			this.activePointerId = e.pointerId;
			this.activePointerType = e.pointerType;
			this.isPanning = true;
			this.panPrevX = e.clientX;
			this.panPrevY = e.clientY;
			this.canvas.addClass('panning');
			this.syncEraserVisualState();
			this.safeSetPointerCapture(e.pointerId);
			this.scheduleRedraw();
			return;
		}

		if (this.isEraserPointerEvent(e)) {
			e.preventDefault();
			this.activePointerId = e.pointerId;
			this.activePointerType = e.pointerType;
			this.isDrawing = false;
			this.isPanning = false;
			this.current = null;
			this.isEraserPointerActive = this.isEraserPointerEvent(e);
			this.syncEraserVisualState();
			// Un bouton latéral peut être pressé pendant le survol : ne rien effacer
			// avant que la pointe (ou l'extrémité gomme) touche réellement la tablette.
			if (e.pressure > 0) {
				const pt: Point = this.screenToWorld(e.clientX, e.clientY, e.pressure, true);
				this.eraseAt(pt.x, pt.y);
			}
			this.scheduleRedraw();
			this.safeSetPointerCapture(e.pointerId);
			return;
		}

		if (e.button === 0) {
			e.preventDefault();
			this.activePointerId = e.pointerId;
			this.activePointerType = e.pointerType;
			this.isEraserPointerActive = false;
			this.syncEraserVisualState();
			this.isDrawing = true;
			this.current = [
				this.screenToWorld(e.clientX, e.clientY, e.pressure, true),
			];
			this.safeSetPointerCapture(e.pointerId);
			this.scheduleRedraw();
		}
	};

	private onPointerMove = (e: PointerEvent): void => {
		if (this.isIgnoredSecondaryPointer(e)) return;

		this.updateRect();
		this.hoverPos = this.screenToLocal(e.clientX, e.clientY);

		if (this.isPanning) {
			if ((e.buttons & 4) === 0 && e.pointerType === 'mouse') {
				this.isPanning = false;
				this.canvas.removeClass('panning');
				this.activePointerId = null;
				this.activePointerType = null;
				this.safeReleasePointerCapture(e.pointerId);
				this.scheduleRedraw();
				return;
			}
			if (
				this.activePointerId !== null &&
				e.pointerId !== this.activePointerId
			) {
				return;
			}
			const dx: number = e.clientX - this.panPrevX;
			const dy: number = e.clientY - this.panPrevY;
			this.panPrevX = e.clientX;
			this.panPrevY = e.clientY;

			if (Math.hypot(dx, dy) < 350) {
				this.offsetX += dx;
				this.offsetY += dy;
				this.scheduleRedraw();
			}
			return;
		}

		const pointerEraserNow: boolean = this.isEraserPointerEvent(e);
		this.isEraserPointerActive = pointerEraserNow;
		this.syncEraserVisualState();

		if (this.isEraserEngaged()) {
			this.isDrawing = false;
			this.current = null;
			// Le bouton du stylet affiche la gomme en survol, mais seul le contact
			// de la pointe avec la tablette (pression > 0) déclenche l'effacement.
			const isTouching: boolean = e.pressure > 0;
			if (isTouching) {
				const pt: Point = this.screenToWorld(e.clientX, e.clientY, e.pressure);
				this.eraseAt(pt.x, pt.y);
			}
			this.scheduleRedraw();
			return;
		}

		if (!this.isDrawing || !this.current) {
			this.scheduleRedraw();
			return;
		}
		if (this.activePointerId !== null && e.pointerId !== this.activePointerId) {
			return;
		}

		const events: PointerEvent[] = this.getCoalescedPointerEvents(e);
		for (const ev of events) {
			const pt: Point = this.screenToWorld(ev.clientX, ev.clientY, ev.pressure);
			this.current.push(pt);
		}

		this.scheduleRedraw();
	};

	private onPointerUp = (e: PointerEvent): void => {
		if (this.activePointerId !== null && e.pointerId !== this.activePointerId) {
			return;
		}

		if (this.isPanning) {
			this.isPanning = false;
			this.canvas.removeClass('panning');
			this.scheduleRedraw();
		}

		const eraserStillHeld = this.isEraserPointerEvent(e) &&
			(e.buttons & (1 | 2 | 32)) !== 0;
		if (this.isEraserPointerActive !== eraserStillHeld) {
			this.isEraserPointerActive = eraserStillHeld;
			this.syncEraserVisualState();
			this.scheduleRedraw();
		}

		if (this.isDrawing) {
			this.isDrawing = false;
			if (this.current && this.current.length > 0) {
				this.commitStroke(this.current);
			}
			this.current = null;
			this.scheduleRedraw();
		}

		this.activePointerId = null;
		this.activePointerType = null;

		this.safeReleasePointerCapture(e.pointerId);
		this.scheduleRedraw();
	};

	private safeHasPointerCapture(pointerId: number): boolean {
		try {
			return this.canvas.hasPointerCapture(pointerId);
		} catch {
			return false;
		}
	}

	private safeSetPointerCapture(pointerId: number): void {
		try {
			if (!this.canvas.hasPointerCapture(pointerId)) {
				this.canvas.setPointerCapture(pointerId);
			}
		} catch {
			// Ignoré si le pointeur n'est plus actif sur la cible
		}
	}

	private safeReleasePointerCapture(pointerId: number): void {
		try {
			if (this.canvas.hasPointerCapture(pointerId)) {
				this.canvas.releasePointerCapture(pointerId);
			}
		} catch {
			// Ignoré si déjà relâché
		}
	}

	private commitStroke(points: Point[]): void {
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;

		for (const p of points) {
			if (p.x < minX) minX = p.x;
			if (p.y < minY) minY = p.y;
			if (p.x > maxX) maxX = p.x;
			if (p.y > maxY) maxY = p.y;
		}

		const r: number = Math.max(12, this.plugin.settings.strokeWidth + 8);
		this.ensureCacheCovers(minX - r, minY - r, maxX + r, maxY + r);
		this.drawStrokeIntoCache(points);
		this.strokes.push(points);
	}

	private drawGrid(
		ctx: CanvasRenderingContext2D,
		viewX0: number,
		viewY0: number,
		viewX1: number,
		viewY1: number,
	): void {
		const minorStep = 32;
		const majorStep = 160;

		const startX: number = Math.floor(viewX0 / minorStep) * minorStep;
		const startY: number = Math.floor(viewY0 / minorStep) * minorStep;

		ctx.save();
		ctx.lineWidth = 1 / Math.max(1, this.dpr);

		ctx.strokeStyle = this.minorGridColor;
		ctx.beginPath();
		for (let x = startX; x <= viewX1; x += minorStep) {
			if (Math.abs(x % majorStep) < 1e-3) continue;
			ctx.moveTo(x, viewY0);
			ctx.lineTo(x, viewY1);
		}
		for (let y = startY; y <= viewY1; y += minorStep) {
			if (Math.abs(y % majorStep) < 1e-3) continue;
			ctx.moveTo(viewX0, y);
			ctx.lineTo(viewX1, y);
		}
		ctx.stroke();

		const majorStartX: number = Math.floor(viewX0 / majorStep) * majorStep;
		const majorStartY: number = Math.floor(viewY0 / majorStep) * majorStep;
		ctx.strokeStyle = this.majorGridColor;
		ctx.beginPath();
		for (let x = majorStartX; x <= viewX1; x += majorStep) {
			ctx.moveTo(x, viewY0);
			ctx.lineTo(x, viewY1);
		}
		for (let y = majorStartY; y <= viewY1; y += majorStep) {
			ctx.moveTo(viewX0, y);
			ctx.lineTo(viewX1, y);
		}
		ctx.stroke();
		ctx.restore();
	}

	private redraw(): void {
		this.rafId = null;
		const ctx: CanvasRenderingContext2D = this.ctx;
		const dpr: number = this.dpr;

		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

		ctx.setTransform(
			dpr,
			0,
			0,
			dpr,
			dpr * this.offsetX,
			dpr * this.offsetY,
		);

		const viewW: number = this.canvas.width / dpr;
		const viewH: number = this.canvas.height / dpr;
		const viewX0: number = -this.offsetX;
		const viewY0: number = -this.offsetY;
		const viewX1: number = viewX0 + viewW;
		const viewY1: number = viewY0 + viewH;

		this.drawGrid(ctx, viewX0, viewY0, viewX1, viewY1);

		const srcX0: number = Math.max(this.cacheMinX, viewX0);
		const srcY0: number = Math.max(this.cacheMinY, viewY0);
		const srcX1: number = Math.min(this.cacheMinX + this.cacheW, viewX1);
		const srcY1: number = Math.min(this.cacheMinY + this.cacheH, viewY1);

		if (srcX1 > srcX0 && srcY1 > srcY0) {
			const cpx: number = (srcX0 - this.cacheMinX) * dpr;
			const cpy: number = (srcY0 - this.cacheMinY) * dpr;
			const cpw: number = (srcX1 - srcX0) * dpr;
			const cph: number = (srcY1 - srcY0) * dpr;

			ctx.drawImage(
				this.cache,
				cpx,
				cpy,
				cpw,
				cph,
				srcX0,
				srcY0,
				srcX1 - srcX0,
				srcY1 - srcY0,
			);
		}

		if (this.current) {
			this.renderStroke(ctx, this.current);
		}

		// Aucun curseur dessiné pour le pinceau : le navigateur affiche son
		// curseur CSS natif. Seul l'aperçu circulaire rouge de la gomme est rendu.
		if (this.hoverPos && !this.isPanning && this.isEraserEngaged()) {
			ctx.save();
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			ctx.beginPath();
			ctx.arc(this.hoverPos.x, this.hoverPos.y, this.eraserRadius, 0, Math.PI * 2);
			ctx.fillStyle = 'rgba(239, 68, 68, 0.18)';
			ctx.fill();
			ctx.lineWidth = 1.5;
			ctx.strokeStyle = 'rgba(239, 68, 68, 0.9)';
			ctx.stroke();
			ctx.restore();
		}
	}

	private scheduleRedraw(): void {
		if (this.rafId !== null) return;
		this.rafId = window.requestAnimationFrame(() => {
			this.redraw();
		});
	}
}