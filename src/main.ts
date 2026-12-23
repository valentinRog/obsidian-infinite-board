import {
	App,
	ItemView,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TAbstractFile,
	TFile,
	WorkspaceLeaf,
} from 'obsidian';

const VIEW_TYPE = 'infinite-canvas-view';
const DRAW_FORMAT_VERSION = 1;
const SPATIAL_CELL_SIZE = 256;

type Point = { x: number; y: number; pressure: number };
type Vec2 = { x: number; y: number };

type Bounds = {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
};

type StrokeEntry = {
	id: number;
	points: Point[];
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
};

interface DrawFileData {
	version: number;
	strokes: Point[][];
}

interface InfiniteCanvasSettings {
	strokeWidth: number;
}

const DEFAULT_SETTINGS: InfiniteCanvasSettings = {
	strokeWidth: 3.5,
};

function get2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
	const ctx: CanvasRenderingContext2D | null = canvas.getContext('2d');
	if (!ctx) throw new Error('Unable to acquire 2D context');
	return ctx;
}

function computeStrokeBounds(points: readonly Point[]): Bounds {
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;

	for (let i = 0; i < points.length; i++) {
		const p = points[i];
		if (!p) continue;
		if (p.x < minX) minX = p.x;
		if (p.y < minY) minY = p.y;
		if (p.x > maxX) maxX = p.x;
		if (p.y > maxY) maxY = p.y;
	}

	if (!Number.isFinite(minX)) {
		return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
	}

	return { minX, minY, maxX, maxY };
}

function boundsIntersect(a: Bounds, b: Bounds): boolean {
	return (
		a.minX <= b.maxX &&
		a.maxX >= b.minX &&
		a.minY <= b.maxY &&
		a.maxY >= b.minY
	);
}

class SpatialStrokeGrid {
	private readonly cellSize: number;
	private readonly cells = new Map<string, Set<StrokeEntry>>();

	constructor(cellSize = SPATIAL_CELL_SIZE) {
		this.cellSize = cellSize;
	}

	private key(cx: number, cy: number): string {
		return `${cx},${cy}`;
	}

	clear(): void {
		this.cells.clear();
	}

	insert(entry: StrokeEntry, margin = 0): void {
		const x0 = Math.floor((entry.minX - margin) / this.cellSize);
		const y0 = Math.floor((entry.minY - margin) / this.cellSize);
		const x1 = Math.floor((entry.maxX + margin) / this.cellSize);
		const y1 = Math.floor((entry.maxY + margin) / this.cellSize);

		for (let cx = x0; cx <= x1; cx++) {
			for (let cy = y0; cy <= y1; cy++) {
				const k = this.key(cx, cy);
				let bucket = this.cells.get(k);
				if (!bucket) {
					bucket = new Set<StrokeEntry>();
					this.cells.set(k, bucket);
				}
				bucket.add(entry);
			}
		}
	}

	remove(entry: StrokeEntry, margin = 0): void {
		const x0 = Math.floor((entry.minX - margin) / this.cellSize);
		const y0 = Math.floor((entry.minY - margin) / this.cellSize);
		const x1 = Math.floor((entry.maxX + margin) / this.cellSize);
		const y1 = Math.floor((entry.maxY + margin) / this.cellSize);

		for (let cx = x0; cx <= x1; cx++) {
			for (let cy = y0; cy <= y1; cy++) {
				const k = this.key(cx, cy);
				const bucket = this.cells.get(k);
				if (!bucket) continue;
				bucket.delete(entry);
				if (bucket.size === 0) {
					this.cells.delete(k);
				}
			}
		}
	}

	queryBounds(bounds: Bounds): StrokeEntry[] {
		const x0 = Math.floor(bounds.minX / this.cellSize);
		const y0 = Math.floor(bounds.minY / this.cellSize);
		const x1 = Math.floor(bounds.maxX / this.cellSize);
		const y1 = Math.floor(bounds.maxY / this.cellSize);

		const result: StrokeEntry[] = [];
		const seen = new Set<number>();

		for (let cx = x0; cx <= x1; cx++) {
			for (let cy = y0; cy <= y1; cy++) {
				const bucket = this.cells.get(this.key(cx, cy));
				if (!bucket) continue;
				for (const entry of bucket) {
					if (seen.has(entry.id)) continue;
					seen.add(entry.id);
					result.push(entry);
				}
			}
		}
		return result;
	}
}

function createIconSvg(paths: readonly string[], viewBox = '0 0 24 24'): SVGSVGElement {
	const ns = 'http://www.w3.org/2000/svg';
	const svg = document.createElementNS(ns, 'svg');
	svg.setAttribute('viewBox', viewBox);
	svg.setAttribute('width', '16');
	svg.setAttribute('height', '16');
	svg.setAttribute('fill', 'none');
	svg.setAttribute('stroke', 'currentColor');
	svg.setAttribute('stroke-width', '2');
	svg.setAttribute('stroke-linecap', 'round');
	svg.setAttribute('stroke-linejoin', 'round');

	for (let i = 0; i < paths.length; i++) {
		const d = paths[i];
		if (!d) continue;
		const el = document.createElementNS(ns, 'path');
		el.setAttribute('d', d);
		svg.appendChild(el);
	}
	return svg;
}

function sanitizeDrawFilename(raw: string): string {
	const trimmed = raw.trim().replace(/[\\/:*?"<>|]/g, '-');
	const withoutExt = trimmed.toLowerCase().endsWith('.draw')
		? trimmed.slice(0, -5)
		: trimmed;
	const safe = withoutExt.trim() || 'canvas';
	return `${safe}.draw`;
}

class SaveNameModal extends Modal {
	private value = '';
	private submitted = false;
	private readonly onSubmit: (name: string) => void;

	constructor(app: App, initialName: string, onSubmit: (name: string) => void) {
		super(app);
		this.value = initialName;
		this.onSubmit = onSubmit;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h3', { text: 'Save infinite canvas' });

		let inputEl!: HTMLInputElement;
		new Setting(contentEl)
			.setName('File name')
			.setDesc('Saved in the vault root with the .draw extension.')
			.addText((text) => {
				inputEl = text.inputEl;
				text
					.setPlaceholder('my-sketch')
					.setValue(this.value)
					.onChange((val) => {
						this.value = val;
					});
				inputEl.addEventListener('keydown', (e: KeyboardEvent) => {
					if (e.key === 'Enter') {
						e.preventDefault();
						this.confirm();
					}
				});
			});

		const btnRow = contentEl.createDiv({
			attr: {
				style: 'display:flex;justify-content:flex-end;gap:8px;margin-top:12px;',
			},
		});

		const cancelBtn = btnRow.createEl('button', { text: 'Cancel' });
		cancelBtn.type = 'button';
		cancelBtn.addEventListener('click', () => this.close());

		const saveBtn = btnRow.createEl('button', {
			text: 'Save',
			cls: 'mod-cta',
		});
		saveBtn.type = 'button';
		saveBtn.addEventListener('click', () => this.confirm());

		window.requestAnimationFrame(() => {
			inputEl.focus();
			inputEl.select();
		});
	}

	private confirm(): void {
		if (this.submitted) return;
		this.submitted = true;
		const name = this.value;
		this.close();
		this.onSubmit(name);
	}
}

export default class InfiniteCanvasPlugin extends Plugin {
	settings: InfiniteCanvasSettings = { ...DEFAULT_SETTINGS };
	private originalOpenLinkText:
		| App['workspace']['openLinkText']
		| null = null;
	private originalLeafOpenFile:
		| ((file: TFile, openState?: unknown) => Promise<void>)
		| null = null;
	private isSwitchingToExistingLeaf = false;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.registerView(
			VIEW_TYPE,
			(leaf: WorkspaceLeaf) => new InfiniteCanvasView(leaf, this),
		);

		this.registerExtensions(['draw'], VIEW_TYPE);

		this.installLeafOpenFileGuard();
		this.installOpenLinkTextDeduplicator();

		this.registerEvent(
			this.app.workspace.on('active-leaf-change', (leaf) => {
				if (this.isSwitchingToExistingLeaf || !leaf) return;
				if (!(leaf.view instanceof InfiniteCanvasView)) return;
				const filePath = leaf.view.getLinkedFilePath();
				if (!filePath) return;

				const duplicate = this.findOpenLeafForFile(filePath, leaf);
				if (!duplicate) return;

				this.isSwitchingToExistingLeaf = true;
				void (async () => {
					try {
						await this.app.workspace.revealLeaf(duplicate);
						if (leaf !== duplicate) {
							leaf.detach();
						}
					} finally {
						this.isSwitchingToExistingLeaf = false;
					}
				})();
			}),
		);

		this.addRibbonIcon('pencil', 'Infinite canvas', () => {
			void this.openNewTemporaryCanvas();
		});

		this.addCommand({
			id: 'open-infinite-canvas',
			name: 'Open infinite canvas',
			callback: () => {
				void this.openNewTemporaryCanvas();
			},
		});

		this.addSettingTab(new InfiniteCanvasSettingTab(this.app, this));
	}

	onunload(): void {
		if (this.originalOpenLinkText) {
			this.app.workspace.openLinkText = this.originalOpenLinkText;
			this.originalOpenLinkText = null;
		}
		if (this.originalLeafOpenFile) {
			(
				WorkspaceLeaf.prototype as unknown as {
					openFile: (file: TFile, openState?: unknown) => Promise<void>;
				}
			).openFile = this.originalLeafOpenFile;
			this.originalLeafOpenFile = null;
		}
	}

	private installLeafOpenFileGuard(): void {
		const plugin = this;
		const proto = WorkspaceLeaf.prototype as unknown as {
			openFile: (file: TFile, openState?: unknown) => Promise<void>;
		};
		const original = proto.openFile;
		this.originalLeafOpenFile = original;

		proto.openFile = async function (
			this: WorkspaceLeaf,
			file: TFile,
			openState?: unknown,
		): Promise<void> {
			if (
				!plugin.isSwitchingToExistingLeaf &&
				file.extension.toLowerCase() === 'draw'
			) {
				const existingLeaf = plugin.findOpenLeafForFile(file.path, this);
				if (existingLeaf) {
					plugin.isSwitchingToExistingLeaf = true;
					try {
						await plugin.app.workspace.revealLeaf(existingLeaf);
						if (this !== existingLeaf) {
							this.detach();
						}
					} finally {
						plugin.isSwitchingToExistingLeaf = false;
					}
					return;
				}
			}

			return original.call(this, file, openState);
		};
	}

	private installOpenLinkTextDeduplicator(): void {
		const workspace = this.app.workspace;
		const original = workspace.openLinkText.bind(workspace);
		this.originalOpenLinkText = workspace.openLinkText;

		workspace.openLinkText = async (
			linktext: string,
			sourcePath: string,
			newLeaf?: boolean | 'tab' | 'split' | 'window',
			openViewState?: Parameters<typeof original>[3],
		): Promise<void> => {
			const cleanLink = linktext.split('#')[0]?.split('^')[0]?.trim() ?? '';
			const resolved = cleanLink
				? this.app.metadataCache.getFirstLinkpathDest(cleanLink, sourcePath)
				: null;

			if (resolved && resolved.extension.toLowerCase() === 'draw') {
				const existingLeaf = this.findOpenLeafForFile(resolved.path);
				if (existingLeaf) {
					await workspace.revealLeaf(existingLeaf);
					return;
				}
			}

			return original(linktext, sourcePath, newLeaf, openViewState);
		};
	}

	public findOpenLeafForFile(
		filePath: string,
		excludeLeaf?: WorkspaceLeaf,
	): WorkspaceLeaf | null {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
		for (let i = 0; i < leaves.length; i++) {
			const leaf = leaves[i];
			if (!leaf || (excludeLeaf && leaf === excludeLeaf)) continue;
			if (leaf.view instanceof InfiniteCanvasView) {
				if (leaf.view.getLinkedFilePath() === filePath) {
					return leaf;
				}
			}
		}
		return null;
	}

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
		for (let i = 0; i < leaves.length; i++) {
			const leaf = leaves[i];
			if (leaf && leaf.view instanceof InfiniteCanvasView) {
				leaf.view.refreshSettings();
			}
		}
	}

	private async openNewTemporaryCanvas(): Promise<void> {
		const { workspace } = this.app;
		const leaf: WorkspaceLeaf = workspace.getLeaf('tab');
		await leaf.setViewState({
			type: VIEW_TYPE,
			active: true,
			state: {},
		});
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
			.setName('Stroke width')
			.setDesc('Sets the maximum stroke thickness based on pen pressure.')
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
					.setTooltip('Reset to default')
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
	private zoomSlider!: HTMLInputElement;
	private zoomLabel!: HTMLElement;
	private panToggleBtn!: HTMLButtonElement;
	private saveBtn!: HTMLButtonElement;

	// Offscreen cache of committed strokes
	private cache!: HTMLCanvasElement;
	private cacheCtx!: CanvasRenderingContext2D;
	private cacheMinX = 0;
	private cacheMinY = 0;
	private cacheW = 0;
	private cacheH = 0;

	// Lightweight overlay canvas for the active stroke
	private activeCanvas!: HTMLCanvasElement;
	private activeCtx!: CanvasRenderingContext2D;
	private activeBakedCount = 0;
	private activePrevPoint: Point | null = null;
	private activePrevMid: Vec2 | null = null;

	private strokes: StrokeEntry[] = [];
	private strokeGrid = new SpatialStrokeGrid(SPATIAL_CELL_SIZE);
	private nextStrokeId = 1;
	private current: Point[] | null = null;

	private linkedFile: TFile | null = null;
	private saveTimer: number | null = null;
	private panToolActive = false;

	private hoverPos: Vec2 | null = null;
	private smoothedPressure = 0.5;

	private offsetX = 0;
	private offsetY = 0;
	private zoom = 1.0;
	private readonly minZoom = 0.25;
	private readonly maxZoom = 1.0;

	private isPanning = false;
	private panPrevX = 0;
	private panPrevY = 0;

	private activePointerId: number | null = null;
	private activePointerType: string | null = null;

	private isDrawing = false;
	private isEraserPointerActive = false;
	private eraserRadius = 7;
	private lastEraseX: number | null = null;
	private lastEraseY: number | null = null;
	private dirtyEraseBounds: Bounds | null = null;
	private rafId: number | null = null;
	private eraseFlushRafId: number | null = null;
	private dpr = 1;

	private rectLeft = 0;
	private rectTop = 0;
	private rectDirty = true;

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
		return this.linkedFile ? this.linkedFile.basename : 'Infinite canvas';
	}

	getIcon(): string {
		return 'pencil';
	}

	public getLinkedFilePath(): string | null {
		return this.linkedFile ? this.linkedFile.path : null;
	}

	public refreshSettings(): void {
		this.syncThemeColors();
		this.rebuildSpatialGrid();
		this.rebuildCacheImmediate();
		this.scheduleRedraw();
	}

	private getStrokeMargin(): number {
		return Math.max(12, this.plugin.settings.strokeWidth + 8);
	}

	private rebuildSpatialGrid(): void {
		const margin = this.getStrokeMargin();
		this.strokeGrid.clear();
		for (let i = 0; i < this.strokes.length; i++) {
			const entry = this.strokes[i];
			if (entry) {
				this.strokeGrid.insert(entry, margin);
			}
		}
	}

	private serializeStrokes(): string {
		const payload: DrawFileData = {
			version: DRAW_FORMAT_VERSION,
			strokes: this.strokes.map((entry) => entry.points),
		};
		return JSON.stringify(payload);
	}

	private flushSaveNow(): Promise<void> {
		if (!this.linkedFile) return Promise.resolve();
		if (this.saveTimer !== null) {
			window.clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		const targetFile = this.linkedFile;
		const serialized = this.serializeStrokes();
		return this.app.vault.modify(targetFile, serialized).catch((err: unknown) => {
			const message = err instanceof Error ? err.message : 'Unknown error';
			new Notice(`Save failed: ${message}`);
		});
	}

	private scheduleAutoSaveIfLinked(): void {
		if (!this.linkedFile) return;

		if (this.saveTimer !== null) {
			window.clearTimeout(this.saveTimer);
		}
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			void this.flushSaveNow();
		}, 350);
	}

	private promptSaveAsNewFile(): void {
		if (this.linkedFile) return;
		new SaveNameModal(this.app, 'canvas', (rawName) => {
			void this.createAndBindFile(rawName);
		}).open();
	}

	private async createAndBindFile(rawName: string): Promise<void> {
		if (this.linkedFile) return;
		const fileName = sanitizeDrawFilename(rawName);
		const existing = this.app.vault.getAbstractFileByPath(fileName);
		if (existing instanceof TFile) {
			const existingLeaf = this.plugin.findOpenLeafForFile(existing.path, this.leaf);
			if (existingLeaf) {
				await this.app.workspace.revealLeaf(existingLeaf);
				new Notice(`"${existing.basename}" is already open.`);
				return;
			}
			this.linkedFile = existing;
			await this.flushSaveNow();
			this.leaf.updateHeader();
			this.syncSaveButtonUi();
			new Notice(`Saved to ${existing.path}`);
			return;
		}

		try {
			const created = await this.app.vault.create(fileName, this.serializeStrokes());
			this.linkedFile = created;
			this.leaf.updateHeader();
			this.syncSaveButtonUi();
			new Notice(`Saved to ${created.path}`);
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : 'Unknown error';
			new Notice(`Create failed: ${message}`);
		}
	}

	private syncSaveButtonUi(): void {
		if (!this.saveBtn) return;
		const isSaved = this.linkedFile !== null;
		this.saveBtn.disabled = isSaved;
		this.saveBtn.toggleClass('is-disabled', isSaved);
		this.saveBtn.setAttribute('aria-disabled', isSaved ? 'true' : 'false');
		this.saveBtn.title = isSaved
			? `Saved (${this.linkedFile?.path})`
			: 'Save canvas as .draw file';
		this.saveBtn.style.background = 'transparent';
		this.saveBtn.style.color = 'var(--text-normal)';
		this.saveBtn.style.opacity = isSaved ? '0.45' : '1';
		this.saveBtn.style.cursor = isSaved ? 'default' : 'pointer';
	}

	async setState(
		state: Record<string, unknown>,
		result: { history: boolean },
	): Promise<void> {
		await super.setState(state, result);
		const filePath = typeof state.file === 'string' ? state.file : null;
		if (!filePath) {
			this.linkedFile = null;
			this.leaf.updateHeader();
			this.syncSaveButtonUi();
			return;
		}

		const existingLeaf = this.plugin.findOpenLeafForFile(filePath, this.leaf);
		if (existingLeaf) {
			await this.app.workspace.revealLeaf(existingLeaf);
			if (this.leaf !== existingLeaf) {
				this.leaf.detach();
			}
			return;
		}

		const abstract = this.app.vault.getAbstractFileByPath(filePath);
		if (!(abstract instanceof TFile)) return;

		this.linkedFile = abstract;
		this.leaf.updateHeader();
		this.syncSaveButtonUi();

		try {
			const content = await this.app.vault.read(abstract);
			if (content.trim().length === 0) {
				this.strokes = [];
				this.strokeGrid.clear();
				this.initCache();
				this.scheduleRedraw();
				return;
			}
			const parsed: unknown = JSON.parse(content);
			const loadedStrokes: StrokeEntry[] = [];
			if (parsed && typeof parsed === 'object') {
				const record = parsed as Partial<DrawFileData>;
				if (Array.isArray(record.strokes)) {
					for (let i = 0; i < record.strokes.length; i++) {
						const rawStroke = record.strokes[i];
						if (!Array.isArray(rawStroke) || rawStroke.length === 0) continue;
						const pts: Point[] = [];
						for (let j = 0; j < rawStroke.length; j++) {
							const rawPt = rawStroke[j];
							if (
								rawPt &&
								typeof rawPt === 'object' &&
								typeof (rawPt as Point).x === 'number' &&
								typeof (rawPt as Point).y === 'number'
							) {
								pts.push({
									x: (rawPt as Point).x,
									y: (rawPt as Point).y,
									pressure:
										typeof (rawPt as Point).pressure === 'number'
											? (rawPt as Point).pressure
											: 0.5,
								});
							}
						}
						if (pts.length > 0) {
							const bounds = computeStrokeBounds(pts);
							loadedStrokes.push({
								id: this.nextStrokeId++,
								points: pts,
								...bounds,
							});
						}
					}
				}
			}
			this.strokes = loadedStrokes;
			this.rebuildSpatialGrid();
			this.rebuildCacheImmediate();
			this.scheduleRedraw();
		} catch {
			// Empty or non-JSON file: keep canvas ready
		}
	}

	getState(): Record<string, unknown> {
		const base = super.getState();
		if (this.linkedFile) {
			return { ...base, file: this.linkedFile.path };
		}
		return base;
	}

	private isPanLocked(): boolean {
		return !this.isAtBaseZoom();
	}

	private isEffectivePanActive(): boolean {
		return this.panToolActive || this.isPanLocked();
	}

	private goToSpawn(): void {
		this.offsetX = 0;
		this.offsetY = 0;
		this.zoom = this.maxZoom;
		this.isPanning = false;
		this.isDrawing = false;
		this.clearActiveStrokeOverlay();
		this.canvas?.removeClass('panning');
		this.syncPanButtonUi();
		this.syncCursorAndZoomUi();
		this.scheduleRedraw();
	}

	private setPanToolActive(active: boolean): void {
		if (this.isPanLocked() && !active) {
			this.syncPanButtonUi();
			return;
		}
		this.panToolActive = active;
		if (this.isEffectivePanActive()) {
			this.isDrawing = false;
			this.clearActiveStrokeOverlay();
			this.isEraserPointerActive = false;
			this.lastEraseX = null;
			this.lastEraseY = null;
			this.syncEraserVisualState();
		} else {
			this.isPanning = false;
			this.canvas?.removeClass('panning');
		}
		this.syncPanButtonUi();
		this.syncCursorAndZoomUi();
		this.scheduleRedraw();
	}

	private syncPanButtonUi(): void {
		if (!this.panToggleBtn) return;
		const locked = this.isPanLocked();
		const active = this.isEffectivePanActive();

		this.panToggleBtn.disabled = locked;
		this.panToggleBtn.toggleClass('is-active', active);
		this.panToggleBtn.toggleClass('is-locked', locked);
		this.panToggleBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
		this.panToggleBtn.setAttribute('aria-disabled', locked ? 'true' : 'false');
		this.panToggleBtn.style.background = active
			? 'var(--interactive-accent)'
			: 'transparent';
		this.panToggleBtn.style.color = active
			? 'var(--text-on-accent)'
			: 'var(--text-normal)';
		this.panToggleBtn.style.opacity = '1';
		this.panToggleBtn.style.cursor = locked ? 'default' : 'pointer';
	}

	private isAtBaseZoom(): boolean {
		return Math.abs(this.zoom - this.maxZoom) < 1e-4;
	}

	private setZoom(newZoom: number, anchorLocal?: Vec2): void {
		const clamped: number = Math.max(
			this.minZoom,
			Math.min(this.maxZoom, newZoom),
		);
		if (Math.abs(clamped - this.zoom) < 1e-5) return;

		if (anchorLocal) {
			const worldBeforeX: number = anchorLocal.x / this.zoom - this.offsetX;
			const worldBeforeY: number = anchorLocal.y / this.zoom - this.offsetY;
			this.zoom = clamped;
			this.offsetX = anchorLocal.x / this.zoom - worldBeforeX;
			this.offsetY = anchorLocal.y / this.zoom - worldBeforeY;
		} else {
			this.zoom = clamped;
		}

		if (!this.isAtBaseZoom()) {
			this.isDrawing = false;
			this.clearActiveStrokeOverlay();
			this.isEraserPointerActive = false;
			this.lastEraseX = null;
			this.lastEraseY = null;
			this.syncEraserVisualState();
		}

		this.syncPanButtonUi();
		this.syncCursorAndZoomUi();
		this.scheduleRedraw();
	}

	private syncCursorAndZoomUi(): void {
		if (this.zoomSlider) {
			this.zoomSlider.value = String(this.zoom);
		}
		if (this.zoomLabel) {
			this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
		}
		if (!this.canvas) return;

		if (this.isEffectivePanActive()) {
			this.canvas.style.cursor = this.isPanning ? 'grabbing' : 'grab';
		} else {
			const cursorSvg =
				'<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="3.5" fill="white" stroke="#202020" stroke-width="1.5"/></svg>';
			this.canvas.style.cursor = `url("data:image/svg+xml,${encodeURIComponent(cursorSvg)}") 6 6, crosshair`;
		}
	}

	private createTopToolbar(): void {
		const bar: HTMLDivElement = this.container.createDiv({
			cls: 'infinite-canvas-zoom-bar',
		});
		bar.style.position = 'absolute';
		bar.style.top = '10px';
		bar.style.right = '12px';
		bar.style.zIndex = '10';
		bar.style.display = 'flex';
		bar.style.alignItems = 'center';
		bar.style.gap = '6px';
		bar.style.padding = '6px 10px';
		bar.style.borderRadius = '8px';
		bar.style.background = 'var(--background-secondary)';
		bar.style.border = '1px solid var(--background-modifier-border)';
		bar.style.fontSize = '12px';
		bar.style.touchAction = 'none';

		const stopPointerPropagation = (e: PointerEvent): void => {
			e.stopPropagation();
		};

		this.saveBtn = bar.createEl('button');
		this.saveBtn.type = 'button';
		this.saveBtn.setAttribute('aria-label', 'Save canvas');
		this.saveBtn.style.padding = '4px 6px';
		this.saveBtn.style.borderRadius = '6px';
		this.saveBtn.style.display = 'inline-flex';
		this.saveBtn.style.alignItems = 'center';
		this.saveBtn.appendChild(
			createIconSvg([
				'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z',
				'M17 21v-8H7v8',
				'M7 3v5h8',
			]),
		);
		this.syncSaveButtonUi();
		this.registerDomEvent(this.saveBtn, 'pointerdown', (e: PointerEvent) => {
			e.stopPropagation();
			e.preventDefault();
			if (this.linkedFile) return;
			this.promptSaveAsNewFile();
		});

		this.panToggleBtn = bar.createEl('button');
		this.panToggleBtn.type = 'button';
		this.panToggleBtn.setAttribute('aria-label', 'Pan mode');
		this.panToggleBtn.style.padding = '4px 6px';
		this.panToggleBtn.style.borderRadius = '6px';
		this.panToggleBtn.style.display = 'inline-flex';
		this.panToggleBtn.style.alignItems = 'center';
		this.panToggleBtn.appendChild(
			createIconSvg([
				'M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2',
				'M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2',
				'M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8',
				'M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15',
			]),
		);
		this.syncPanButtonUi();
		this.registerDomEvent(this.panToggleBtn, 'pointerdown', (e: PointerEvent) => {
			e.stopPropagation();
			e.preventDefault();
			if (this.isPanLocked()) return;
			this.setPanToolActive(!this.panToolActive);
		});

		const spawnBtn = bar.createEl('button');
		spawnBtn.type = 'button';
		spawnBtn.setAttribute('aria-label', 'Spawn');
		spawnBtn.style.background = 'transparent';
		spawnBtn.style.color = 'var(--text-normal)';
		spawnBtn.style.cursor = 'pointer';
		spawnBtn.style.padding = '4px 6px';
		spawnBtn.style.borderRadius = '6px';
		spawnBtn.style.display = 'inline-flex';
		spawnBtn.style.alignItems = 'center';
		spawnBtn.appendChild(
			createIconSvg([
				'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8',
				'M3 3v5h5',
				'M12 8v8',
				'M8 12h8',
			]),
		);
		this.registerDomEvent(spawnBtn, 'pointerdown', (e: PointerEvent) => {
			e.stopPropagation();
			e.preventDefault();
			this.goToSpawn();
		});

		this.zoomSlider = bar.createEl('input', { type: 'range' });
		this.zoomSlider.min = String(this.minZoom);
		this.zoomSlider.max = String(this.maxZoom);
		this.zoomSlider.step = '0.05';
		this.zoomSlider.value = String(this.zoom);
		this.zoomSlider.style.width = '100px';
		this.zoomSlider.style.cursor = 'pointer';

		this.zoomLabel = bar.createEl('span', { text: '100%' });
		this.zoomLabel.style.minWidth = '38px';
		this.zoomLabel.style.textAlign = 'right';
		this.zoomLabel.style.fontVariantNumeric = 'tabular-nums';

		this.registerDomEvent(this.zoomSlider, 'input', () => {
			this.setZoom(Number(this.zoomSlider.value));
		});
		this.registerDomEvent(this.zoomSlider, 'pointerdown', stopPointerPropagation);
	}

	private isDarkTheme(style: CSSStyleDeclaration): boolean {
		if (document.body.hasClass('theme-dark')) return true;
		if (document.body.hasClass('theme-light')) return false;
		const bg: string = style.getPropertyValue('--background-primary').trim();
		const match: RegExpMatchArray | null = bg.match(
			/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i,
		);
		if (match?.[1] && match[2] && match[3]) {
			const r = Number(match[1]);
			const g = Number(match[2]);
			const b = Number(match[3]);
			const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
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
		const clamped = Math.max(0.05, Math.min(1, pressure));
		const curve = Math.pow(clamped, 0.65);
		const baseWidth = Math.max(1.2, this.plugin.settings.strokeWidth * 0.32);
		const variableRange = this.plugin.settings.strokeWidth * 0.85;
		return baseWidth + curve * variableRange;
	}

	private smoothPressure(rawPressure: number, isStart = false): number {
		const effectiveRaw =
			rawPressure > 0
				? isStart
					? Math.max(rawPressure, 0.45)
					: rawPressure
				: 0.55;

		if (isStart) {
			this.smoothedPressure = effectiveRaw;
			return effectiveRaw;
		}
		const alpha = 0.4;
		this.smoothedPressure =
			this.smoothedPressure + alpha * (effectiveRaw - this.smoothedPressure);
		return this.smoothedPressure;
	}

	private isEraserEngaged(): boolean {
		return (
			!this.isEffectivePanActive() &&
			this.isAtBaseZoom() &&
			this.isEraserPointerActive
		);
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
		this.lastEraseX = null;
		this.lastEraseY = null;
		this.isPanning = false;
		this.clearActiveStrokeOverlay();
		this.hoverPos = null;
		this.activePointerId = null;
		this.activePointerType = null;
		this.canvas.removeClass('panning');
		this.canvas.removeClass('erasing');
		this.syncPanButtonUi();
		this.syncCursorAndZoomUi();
	}

	async onOpen(): Promise<void> {
		this.container = this.contentEl;
		this.container.empty();
		this.container.addClass('infinite-canvas-container');
		this.container.style.position = 'relative';

		this.createTopToolbar();

		this.canvas = this.container.createEl('canvas');
		this.canvas.addClass('infinite-canvas');
		this.ctx = get2dContext(this.canvas);
		this.syncCursorAndZoomUi();

		this.syncThemeColors();

		this.dpr = window.devicePixelRatio || 1;
		this.initCache();
		this.initActiveOverlay();

		const ro = new ResizeObserver(() => {
			this.rectDirty = true;
			this.resize();
		});
		ro.observe(this.container);
		this.register(() => {
			ro.disconnect();
		});

		this.registerEvent(
			this.app.vault.on('rename', (file: TAbstractFile, oldPath: string) => {
				if (!(file instanceof TFile)) return;
				if (this.linkedFile === file || this.linkedFile?.path === oldPath) {
					this.linkedFile = file;
					this.leaf.updateHeader();
					this.syncSaveButtonUi();
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on('delete', (file: TAbstractFile) => {
				if (this.linkedFile === file) {
					this.linkedFile = null;
					this.leaf.updateHeader();
					this.syncSaveButtonUi();
				}
			}),
		);

		this.registerEvent(
			this.app.workspace.on('css-change', () => {
				this.syncThemeColors();
				this.rebuildSpatialGrid();
				this.rebuildCacheImmediate();
				this.scheduleRedraw();
			}),
		);

		this.registerDomEvent(window, 'scroll', () => {
			this.rectDirty = true;
		});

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
				this.lastEraseX = null;
				this.lastEraseY = null;
				this.syncEraserVisualState();
				this.scheduleRedraw();
			}
		});

		this.registerDomEvent(
			this.canvas,
			'wheel',
			(e: WheelEvent) => {
				e.preventDefault();
				this.ensureRect();
				const local = this.screenToLocal(e.clientX, e.clientY);
				const factor = e.deltaY < 0 ? 1.08 : 1 / 1.08;
				this.setZoom(this.zoom * factor, local);
			},
			{ passive: false },
		);

		this.registerDomEvent(this.canvas, 'mousedown', (e: MouseEvent) => {
			if (e.button === 1) e.preventDefault();
		});
		this.registerDomEvent(this.canvas, 'auxclick', (e: MouseEvent) => {
			e.preventDefault();
		});
		this.registerDomEvent(this.canvas, 'contextmenu', (e: MouseEvent) => {
			e.preventDefault();
		});

		this.registerDomEvent(window, 'keydown', (e: KeyboardEvent) => {
			if (this.app.workspace.activeLeaf?.view !== this) return;
			const target = e.target;
			if (
				target instanceof HTMLInputElement ||
				target instanceof HTMLTextAreaElement ||
				target instanceof HTMLSelectElement ||
				(target instanceof HTMLElement && target.isContentEditable)
			) {
				return;
			}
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
		if (this.eraseFlushRafId !== null) {
			window.cancelAnimationFrame(this.eraseFlushRafId);
			this.eraseFlushRafId = null;
		}
		if (this.saveTimer !== null) {
			window.clearTimeout(this.saveTimer);
			this.saveTimer = null;
			await this.flushSaveNow();
		}
	}

	private scheduleResize(): void {
		const raf = window.requestAnimationFrame(() => {
			this.rectDirty = true;
			this.resize();
		});
		const timeout = window.setTimeout(() => {
			this.rectDirty = true;
			this.resize();
		}, 50);
		this.register(() => {
			window.cancelAnimationFrame(raf);
			window.clearTimeout(timeout);
		});
	}

	private makeCache(w: number, h: number): HTMLCanvasElement {
		const c = createEl('canvas');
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
		this.dirtyEraseBounds = null;
	}

	private initActiveOverlay(): void {
		this.activeCanvas = createEl('canvas');
		this.activeCanvas.width = Math.max(1, this.canvas.width);
		this.activeCanvas.height = Math.max(1, this.canvas.height);
		this.activeCtx = get2dContext(this.activeCanvas);
		this.activeBakedCount = 0;
		this.activePrevPoint = null;
		this.activePrevMid = null;
	}

	private clearActiveStrokeOverlay(): void {
		this.current = null;
		this.activeBakedCount = 0;
		this.activePrevPoint = null;
		this.activePrevMid = null;
		if (this.activeCtx && this.activeCanvas) {
			this.activeCtx.setTransform(1, 0, 0, 1, 0, 0);
			this.activeCtx.clearRect(
				0,
				0,
				this.activeCanvas.width,
				this.activeCanvas.height,
			);
		}
	}

	private rebuildCacheImmediate(): void {
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;

		for (let i = 0; i < this.strokes.length; i++) {
			const entry = this.strokes[i];
			if (!entry) continue;
			if (entry.minX < minX) minX = entry.minX;
			if (entry.minY < minY) minY = entry.minY;
			if (entry.maxX > maxX) maxX = entry.maxX;
			if (entry.maxY > maxY) maxY = entry.maxY;
		}

		this.initCache();
		const margin = this.getStrokeMargin();
		if (Number.isFinite(minX)) {
			this.ensureCacheCovers(
				minX - margin,
				minY - margin,
				maxX + margin,
				maxY + margin,
			);
		}

		for (let i = 0; i < this.strokes.length; i++) {
			const entry = this.strokes[i];
			if (entry) {
				this.drawStrokeIntoCache(entry.points);
			}
		}
	}

	private mergeDirtyEraseBounds(bounds: Bounds): void {
		if (!this.dirtyEraseBounds) {
			this.dirtyEraseBounds = { ...bounds };
			return;
		}
		this.dirtyEraseBounds.minX = Math.min(this.dirtyEraseBounds.minX, bounds.minX);
		this.dirtyEraseBounds.minY = Math.min(this.dirtyEraseBounds.minY, bounds.minY);
		this.dirtyEraseBounds.maxX = Math.max(this.dirtyEraseBounds.maxX, bounds.maxX);
		this.dirtyEraseBounds.maxY = Math.max(this.dirtyEraseBounds.maxY, bounds.maxY);
	}

	private scheduleEraseCacheFlush(): void {
		if (this.eraseFlushRafId !== null) return;
		this.eraseFlushRafId = window.requestAnimationFrame(() => {
			this.eraseFlushRafId = null;
			this.flushDirtyEraseCache();
			this.redraw();
		});
	}

	private flushDirtyEraseCache(): void {
		const dirty = this.dirtyEraseBounds;
		this.dirtyEraseBounds = null;
		if (!dirty) return;

		const margin = this.getStrokeMargin();
		const region: Bounds = {
			minX: Math.max(this.cacheMinX, dirty.minX - margin),
			minY: Math.max(this.cacheMinY, dirty.minY - margin),
			maxX: Math.min(this.cacheMinX + this.cacheW, dirty.maxX + margin),
			maxY: Math.min(this.cacheMinY + this.cacheH, dirty.maxY + margin),
		};

		if (region.maxX <= region.minX || region.maxY <= region.minY) return;

		const ctx = this.cacheCtx;
		const px = (region.minX - this.cacheMinX) * this.dpr;
		const py = (region.minY - this.cacheMinY) * this.dpr;
		const pw = (region.maxX - region.minX) * this.dpr;
		const ph = (region.maxY - region.minY) * this.dpr;

		ctx.save();
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(px, py, pw, ph);

		ctx.setTransform(
			this.dpr,
			0,
			0,
			this.dpr,
			-this.cacheMinX * this.dpr,
			-this.cacheMinY * this.dpr,
		);
		ctx.beginPath();
		ctx.rect(
			region.minX,
			region.minY,
			region.maxX - region.minX,
			region.maxY - region.minY,
		);
		ctx.clip();

		const queryRegion: Bounds = {
			minX: region.minX - margin,
			minY: region.minY - margin,
			maxX: region.maxX + margin,
			maxY: region.maxY + margin,
		};
		const candidates = this.strokeGrid.queryBounds(queryRegion);
		for (let i = 0; i < candidates.length; i++) {
			const entry = candidates[i];
			if (!entry) continue;
			if (!boundsIntersect(entry, queryRegion)) continue;
			this.renderStroke(ctx, entry.points);
		}
		ctx.restore();
	}

	private ensureCacheCovers(
		minX: number,
		minY: number,
		maxX: number,
		maxY: number,
	): void {
		const pad = 500;
		const needMinX = Math.min(this.cacheMinX, minX - pad);
		const needMinY = Math.min(this.cacheMinY, minY - pad);
		const needMaxX = Math.max(this.cacheMinX + this.cacheW, maxX + pad);
		const needMaxY = Math.max(this.cacheMinY + this.cacheH, maxY + pad);

		const cacheMaxX = this.cacheMinX + this.cacheW;
		const cacheMaxY = this.cacheMinY + this.cacheH;

		if (
			needMinX === this.cacheMinX &&
			needMinY === this.cacheMinY &&
			needMaxX === cacheMaxX &&
			needMaxY === cacheMaxY
		) {
			return;
		}

		const newW = needMaxX - needMinX;
		const newH = needMaxY - needMinY;

		const newCache = this.makeCache(newW, newH);
		const newCtx = get2dContext(newCache);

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

	private drawStrokeIntoCache(points: readonly Point[]): void {
		const ctx = this.cacheCtx;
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

	private bakeActiveStrokeIncrement(): void {
		if (!this.current || this.current.length === 0) return;

		const ctx = this.activeCtx;
		const scale = this.dpr * this.zoom;
		ctx.setTransform(
			scale,
			0,
			0,
			scale,
			scale * this.offsetX,
			scale * this.offsetY,
		);
		ctx.fillStyle = this.strokeColor;
		ctx.strokeStyle = this.strokeColor;
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';

		const startIdx = this.activeBakedCount;
		const endIdx = this.current.length;
		if (startIdx >= endIdx) return;

		if (startIdx === 0) {
			const first = this.current[0];
			if (first) {
				ctx.beginPath();
				ctx.arc(
					first.x,
					first.y,
					Math.max(1.4, this.getLineWidth(Math.max(first.pressure, 0.6)) / 2),
					0,
					Math.PI * 2,
				);
				ctx.fill();
				this.activePrevPoint = first;
				this.activePrevMid = { x: first.x, y: first.y };
			}
			this.activeBakedCount = 1;
		}

		for (let i = Math.max(1, startIdx); i < endIdx; i++) {
			const curr = this.current[i];
			const prev = this.activePrevPoint ?? this.current[i - 1];
			if (!prev || !curr) continue;

			const midX = (prev.x + curr.x) * 0.5;
			const midY = (prev.y + curr.y) * 0.5;
			const from = this.activePrevMid ?? { x: prev.x, y: prev.y };

			const avgPressure = (prev.pressure + curr.pressure) * 0.5;
			ctx.lineWidth = this.getLineWidth(avgPressure);
			ctx.beginPath();
			ctx.moveTo(from.x, from.y);
			ctx.quadraticCurveTo(prev.x, prev.y, midX, midY);
			ctx.stroke();

			this.activePrevPoint = curr;
			this.activePrevMid = { x: midX, y: midY };
		}

		this.activeBakedCount = endIdx;
	}

	private renderStroke(
		ctx: CanvasRenderingContext2D,
		points: readonly Point[],
	): void {
		if (points.length === 0) return;

		ctx.fillStyle = this.strokeColor;
		ctx.strokeStyle = this.strokeColor;
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';

		const first = points[0];
		if (!first) return;

		if (points.length === 1) {
			ctx.beginPath();
			ctx.arc(
				first.x,
				first.y,
				Math.max(1.4, this.getLineWidth(Math.max(first.pressure, 0.6)) / 2),
				0,
				Math.PI * 2,
			);
			ctx.fill();
			return;
		}

		let prev = first;
		let prevMid: Vec2 = { x: first.x, y: first.y };

		for (let i = 1; i < points.length; i++) {
			const curr = points[i];
			if (!curr) continue;
			const midX = (prev.x + curr.x) * 0.5;
			const midY = (prev.y + curr.y) * 0.5;
			const avgPressure = (prev.pressure + curr.pressure) * 0.5;

			ctx.lineWidth = this.getLineWidth(avgPressure);
			ctx.beginPath();
			ctx.moveTo(prevMid.x, prevMid.y);
			ctx.quadraticCurveTo(prev.x, prev.y, midX, midY);
			ctx.stroke();

			prev = curr;
			prevMid = { x: midX, y: midY };
		}
	}

	private clearAll(): void {
		this.strokes = [];
		this.strokeGrid.clear();
		this.dirtyEraseBounds = null;
		this.clearActiveStrokeOverlay();
		this.offsetX = 0;
		this.offsetY = 0;
		this.initCache();
		this.scheduleAutoSaveIfLinked();
		this.scheduleRedraw();
	}

	private eraseAt(worldX: number, worldY: number): void {
		if (!this.isAtBaseZoom() || this.isEffectivePanActive()) return;

		if (this.lastEraseX !== null && this.lastEraseY !== null) {
			const moveDx = worldX - this.lastEraseX;
			const moveDy = worldY - this.lastEraseY;
			if (moveDx * moveDx + moveDy * moveDy < 1.5) {
				return;
			}
		}
		this.lastEraseX = worldX;
		this.lastEraseY = worldY;

		const margin = this.getStrokeMargin();
		const hitPad = this.eraserRadius + this.plugin.settings.strokeWidth;
		const r2 = this.eraserRadius * this.eraserRadius;

		const queryBounds: Bounds = {
			minX: worldX - hitPad,
			minY: worldY - hitPad,
			maxX: worldX + hitPad,
			maxY: worldY + hitPad,
		};

		const candidates = this.strokeGrid.queryBounds(queryBounds);
		if (candidates.length === 0) return;

		const toRemoveIds = new Set<number>();
		let removedDirty: Bounds | null = null;

		for (let c = 0; c < candidates.length; c++) {
			const entry = candidates[c];
			if (!entry) continue;
			if (
				worldX < entry.minX - hitPad ||
				worldX > entry.maxX + hitPad ||
				worldY < entry.minY - hitPad ||
				worldY > entry.maxY + hitPad
			) {
				continue;
			}

			const stroke = entry.points;
			let hit = false;
			for (let i = 0; i < stroke.length; i++) {
				const p = stroke[i];
				if (!p) continue;
				const dx = p.x - worldX;
				const dy = p.y - worldY;
				if (dx * dx + dy * dy <= r2) {
					hit = true;
					break;
				}
				if (i > 0) {
					const prev = stroke[i - 1];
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
						hit = true;
						break;
					}
				}
			}

			if (hit) {
				toRemoveIds.add(entry.id);
				this.strokeGrid.remove(entry, margin);
				if (!removedDirty) {
					removedDirty = {
						minX: entry.minX,
						minY: entry.minY,
						maxX: entry.maxX,
						maxY: entry.maxY,
					};
				} else {
					removedDirty.minX = Math.min(removedDirty.minX, entry.minX);
					removedDirty.minY = Math.min(removedDirty.minY, entry.minY);
					removedDirty.maxX = Math.max(removedDirty.maxX, entry.maxX);
					removedDirty.maxY = Math.max(removedDirty.maxY, entry.maxY);
				}
			}
		}

		if (toRemoveIds.size === 0 || !removedDirty) return;

		this.strokes = this.strokes.filter((entry) => !toRemoveIds.has(entry.id));
		this.mergeDirtyEraseBounds(removedDirty);
		this.scheduleEraseCacheFlush();
		this.scheduleAutoSaveIfLinked();
	}

	private distToSegmentSquared(
		px: number,
		py: number,
		x1: number,
		y1: number,
		x2: number,
		y2: number,
	): number {
		const vx = x2 - x1;
		const vy = y2 - y1;
		const l2 = vx * vx + vy * vy;
		if (l2 === 0) {
			const dx = px - x1;
			const dy = py - y1;
			return dx * dx + dy * dy;
		}
		let t = ((px - x1) * vx + (py - y1) * vy) / l2;
		if (t < 0) t = 0;
		else if (t > 1) t = 1;
		const projX = x1 + t * vx;
		const projY = y1 + t * vy;
		const dx = px - projX;
		const dy = py - projY;
		return dx * dx + dy * dy;
	}

	private resize(): void {
		const rect = this.container.getBoundingClientRect();
		if (rect.width === 0 || rect.height === 0) return;

		const newDpr = window.devicePixelRatio || 1;
		const dprChanged = newDpr !== this.dpr;
		this.dpr = newDpr;

		this.rectLeft = rect.left;
		this.rectTop = rect.top;
		this.rectDirty = false;

		const w = Math.max(1, Math.floor(rect.width * this.dpr));
		const h = Math.max(1, Math.floor(rect.height * this.dpr));

		if (this.canvas.width !== w || this.canvas.height !== h) {
			this.canvas.width = w;
			this.canvas.height = h;
		}
		if (this.activeCanvas) {
			this.activeCanvas.width = w;
			this.activeCanvas.height = h;
			this.activeBakedCount = 0;
			this.activePrevPoint = null;
			this.activePrevMid = null;
		}

		if (dprChanged && this.strokes.length > 0) {
			this.rebuildCacheImmediate();
		}

		this.scheduleRedraw();
	}

	private ensureRect(): void {
		if (!this.rectDirty) return;
		const rect = this.canvas.getBoundingClientRect();
		this.rectLeft = rect.left;
		this.rectTop = rect.top;
		this.rectDirty = false;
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
		const local = this.screenToLocal(clientX, clientY);
		return {
			x: local.x / this.zoom - this.offsetX,
			y: local.y / this.zoom - this.offsetY,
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
				for (let i = 0; i < raw.length; i++) {
					const item = raw[i];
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

		this.ensureRect();
		this.hoverPos = this.screenToLocal(e.clientX, e.clientY);
		this.canvas.focus({ preventScroll: true });

		const shouldPan =
			e.button === 1 || (this.isEffectivePanActive() && e.button === 0);

		if (shouldPan) {
			e.preventDefault();
			if (this.isDrawing && this.current && this.current.length > 0) {
				this.commitStroke(this.current);
			}
			this.isDrawing = false;
			this.isEraserPointerActive = false;
			this.lastEraseX = null;
			this.lastEraseY = null;
			this.clearActiveStrokeOverlay();
			this.activePointerId = e.pointerId;
			this.activePointerType = e.pointerType;
			this.isPanning = true;
			this.panPrevX = e.clientX;
			this.panPrevY = e.clientY;
			this.canvas.addClass('panning');
			this.syncEraserVisualState();
			this.syncCursorAndZoomUi();
			this.safeSetPointerCapture(e.pointerId);
			this.scheduleRedraw();
			return;
		}

		if (!this.isAtBaseZoom()) return;

		if (this.isEraserPointerEvent(e)) {
			e.preventDefault();
			this.activePointerId = e.pointerId;
			this.activePointerType = e.pointerType;
			this.isDrawing = false;
			this.isPanning = false;
			this.clearActiveStrokeOverlay();
			this.isEraserPointerActive = true;
			this.lastEraseX = null;
			this.lastEraseY = null;
			this.syncEraserVisualState();
			if (e.pressure > 0) {
				const pt = this.screenToWorld(e.clientX, e.clientY, e.pressure, true);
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
			this.lastEraseX = null;
			this.lastEraseY = null;
			this.syncEraserVisualState();
			this.isDrawing = true;
			this.clearActiveStrokeOverlay();
			this.current = [
				this.screenToWorld(e.clientX, e.clientY, e.pressure, true),
			];
			this.bakeActiveStrokeIncrement();
			this.safeSetPointerCapture(e.pointerId);
			this.scheduleRedraw();
		}
	};

	private onPointerMove = (e: PointerEvent): void => {
		if (this.isIgnoredSecondaryPointer(e)) return;

		this.hoverPos = this.screenToLocal(e.clientX, e.clientY);

		if (this.isPanning) {
			if (
				(e.buttons & 4) === 0 &&
				!this.isEffectivePanActive() &&
				e.pointerType === 'mouse'
			) {
				this.isPanning = false;
				this.canvas.removeClass('panning');
				this.activePointerId = null;
				this.activePointerType = null;
				this.syncCursorAndZoomUi();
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
			const dx = (e.clientX - this.panPrevX) / this.zoom;
			const dy = (e.clientY - this.panPrevY) / this.zoom;
			this.panPrevX = e.clientX;
			this.panPrevY = e.clientY;

			if (Math.hypot(dx, dy) < 400) {
				this.offsetX += dx;
				this.offsetY += dy;
				this.scheduleRedraw();
			}
			return;
		}

		if (this.isEffectivePanActive()) {
			this.isDrawing = false;
			this.clearActiveStrokeOverlay();
			this.isEraserPointerActive = false;
			this.lastEraseX = null;
			this.lastEraseY = null;
			this.syncEraserVisualState();
			return;
		}

		const pointerEraserNow = this.isEraserPointerEvent(e);
		const eraserChanged = this.isEraserPointerActive !== pointerEraserNow;
		this.isEraserPointerActive = pointerEraserNow;
		if (eraserChanged) {
			this.syncEraserVisualState();
		}

		if (this.isEraserEngaged()) {
			this.isDrawing = false;
			this.clearActiveStrokeOverlay();
			if (e.pressure > 0) {
				const pt = this.screenToWorld(e.clientX, e.clientY, e.pressure);
				this.eraseAt(pt.x, pt.y);
			}
			this.scheduleRedraw();
			return;
		}

		this.lastEraseX = null;
		this.lastEraseY = null;

		if (!this.isDrawing || !this.current) {
			if (eraserChanged) {
				this.scheduleRedraw();
			}
			return;
		}
		if (this.activePointerId !== null && e.pointerId !== this.activePointerId) {
			return;
		}

		const events = this.getCoalescedPointerEvents(e);
		for (let i = 0; i < events.length; i++) {
			const ev = events[i];
			if (!ev) continue;
			this.current.push(
				this.screenToWorld(ev.clientX, ev.clientY, ev.pressure),
			);
		}
		this.bakeActiveStrokeIncrement();
		this.scheduleRedraw();
	};

	private onPointerUp = (e: PointerEvent): void => {
		if (this.activePointerId !== null && e.pointerId !== this.activePointerId) {
			return;
		}

		if (this.isPanning) {
			this.isPanning = false;
			this.canvas.removeClass('panning');
			this.syncCursorAndZoomUi();
			this.scheduleRedraw();
		}

		const eraserStillHeld =
			!this.isEffectivePanActive() &&
			this.isEraserPointerEvent(e) &&
			(e.buttons & (1 | 2 | 32)) !== 0;
		if (this.isEraserPointerActive !== eraserStillHeld) {
			this.isEraserPointerActive = eraserStillHeld;
			this.syncEraserVisualState();
			this.scheduleRedraw();
		}
		if (!eraserStillHeld) {
			this.lastEraseX = null;
			this.lastEraseY = null;
		}

		if (this.isDrawing) {
			this.isDrawing = false;
			if (this.current && this.current.length > 0 && this.isAtBaseZoom()) {
				this.commitStroke(this.current);
			}
			this.clearActiveStrokeOverlay();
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
			// Ignore
		}
	}

	private safeReleasePointerCapture(pointerId: number): void {
		try {
			if (this.canvas.hasPointerCapture(pointerId)) {
				this.canvas.releasePointerCapture(pointerId);
			}
		} catch {
			// Ignore
		}
	}

	private commitStroke(points: Point[]): void {
		const bounds = computeStrokeBounds(points);
		const margin = this.getStrokeMargin();
		this.ensureCacheCovers(
			bounds.minX - margin,
			bounds.minY - margin,
			bounds.maxX + margin,
			bounds.maxY + margin,
		);
		this.drawStrokeIntoCache(points);
		const entry: StrokeEntry = {
			id: this.nextStrokeId++,
			points,
			...bounds,
		};
		this.strokes.push(entry);
		this.strokeGrid.insert(entry, margin);
		this.scheduleAutoSaveIfLinked();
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

		const startX = Math.floor(viewX0 / minorStep) * minorStep;
		const startY = Math.floor(viewY0 / minorStep) * minorStep;

		ctx.lineWidth = 1 / Math.max(1, this.dpr * this.zoom);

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

		const majorStartX = Math.floor(viewX0 / majorStep) * majorStep;
		const majorStartY = Math.floor(viewY0 / majorStep) * majorStep;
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
	}

	private redraw(): void {
		this.rafId = null;

		if (this.dirtyEraseBounds && this.eraseFlushRafId === null) {
			this.flushDirtyEraseCache();
		}

		const ctx = this.ctx;
		const dpr = this.dpr;
		const scale = dpr * this.zoom;

		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

		ctx.setTransform(
			scale,
			0,
			0,
			scale,
			scale * this.offsetX,
			scale * this.offsetY,
		);

		const cssW = this.canvas.width / dpr;
		const cssH = this.canvas.height / dpr;
		const viewW = cssW / this.zoom;
		const viewH = cssH / this.zoom;
		const viewX0 = -this.offsetX;
		const viewY0 = -this.offsetY;
		const viewX1 = viewX0 + viewW;
		const viewY1 = viewY0 + viewH;

		this.drawGrid(ctx, viewX0, viewY0, viewX1, viewY1);

		const srcX0 = Math.max(this.cacheMinX, viewX0);
		const srcY0 = Math.max(this.cacheMinY, viewY0);
		const srcX1 = Math.min(this.cacheMinX + this.cacheW, viewX1);
		const srcY1 = Math.min(this.cacheMinY + this.cacheH, viewY1);

		if (srcX1 > srcX0 && srcY1 > srcY0) {
			ctx.drawImage(
				this.cache,
				(srcX0 - this.cacheMinX) * dpr,
				(srcY0 - this.cacheMinY) * dpr,
				(srcX1 - srcX0) * dpr,
				(srcY1 - srcY0) * dpr,
				srcX0,
				srcY0,
				srcX1 - srcX0,
				srcY1 - srcY0,
			);
		}

		if (this.current && this.activeCanvas) {
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.drawImage(this.activeCanvas, 0, 0);
		}

		if (this.hoverPos && !this.isPanning && this.isEraserEngaged()) {
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			ctx.beginPath();
			ctx.arc(
				this.hoverPos.x,
				this.hoverPos.y,
				this.eraserRadius,
				0,
				Math.PI * 2,
			);
			ctx.fillStyle = 'rgba(239, 68, 68, 0.18)';
			ctx.fill();
			ctx.lineWidth = 1.5;
			ctx.strokeStyle = 'rgba(239, 68, 68, 0.9)';
			ctx.stroke();
		}
	}

	private scheduleRedraw(): void {
		if (this.rafId !== null) return;
		this.rafId = window.requestAnimationFrame(() => {
			this.redraw();
		});
	}
}