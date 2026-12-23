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

type Point = { x: number; y: number; pressure: number };
type Vec2 = { x: number; y: number };

type StrokeEntry = {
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

function computeStrokeBounds(points: readonly Point[]): {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
} {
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

	if (!Number.isFinite(minX)) {
		return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
	}

	return { minX, minY, maxX, maxY };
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

	for (const d of paths) {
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
		for (const leaf of leaves) {
			if (excludeLeaf && leaf === excludeLeaf) continue;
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
		for (const leaf of leaves) {
			if (leaf.view instanceof InfiniteCanvasView) {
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

	private cache!: HTMLCanvasElement;
	private cacheCtx!: CanvasRenderingContext2D;
	private cacheMinX = 0;
	private cacheMinY = 0;
	private cacheW = 0;
	private cacheH = 0;

	private cacheDirty = false;
	private cacheRebuildRafId: number | null = null;
	private cacheRebuildIndex = 0;
	private cacheRebuildMinX = Infinity;
	private cacheRebuildMinY = Infinity;
	private cacheRebuildMaxX = -Infinity;
	private cacheRebuildMaxY = -Infinity;
	private cacheRebuildStarted = false;

	private strokes: StrokeEntry[] = [];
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
		this.startChunkedCacheRebuild();
		this.scheduleRedraw();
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
				this.startChunkedCacheRebuild();
				this.scheduleRedraw();
				return;
			}
			const parsed: unknown = JSON.parse(content);
			const loadedStrokes: StrokeEntry[] = [];
			if (parsed && typeof parsed === 'object') {
				const record = parsed as Partial<DrawFileData>;
				if (Array.isArray(record.strokes)) {
					for (const rawStroke of record.strokes) {
						if (!Array.isArray(rawStroke) || rawStroke.length === 0) continue;
						const pts: Point[] = [];
						for (const rawPt of rawStroke) {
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
							loadedStrokes.push({ points: pts, ...bounds });
						}
					}
				}
			}
			this.strokes = loadedStrokes;
			this.startChunkedCacheRebuild();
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
		this.current = null;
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
			this.current = null;
			this.isEraserPointerActive = false;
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
		this.panToggleBtn.setAttribute(
			'aria-pressed',
			active ? 'true' : 'false',
		);
		this.panToggleBtn.setAttribute(
			'aria-disabled',
			locked ? 'true' : 'false',
		);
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
			this.current = null;
			this.isEraserPointerActive = false;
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
		const curve: number = Math.pow(clamped, 0.65);
		const baseWidth: number = Math.max(
			1.2,
			this.plugin.settings.strokeWidth * 0.32,
		);
		const variableRange: number = this.plugin.settings.strokeWidth * 0.85;
		return baseWidth + curve * variableRange;
	}

	private smoothPressure(rawPressure: number, isStart = false): number {
		const effectiveRaw: number =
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
		this.isPanning = false;
		this.current = null;
		this.hoverPos = null;
		this.activePointerId = null;
		this.activePointerType = null;
		this.canvas.removeClass('panning');
		this.canvas.removeClass('erasing');
		this.syncPanButtonUi();
		this.syncCursorAndZoomUi();
		if (this.cacheDirty) {
			this.startChunkedCacheRebuild();
		}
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

		const ro = new ResizeObserver(() => {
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
				this.startChunkedCacheRebuild();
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
				if (this.cacheDirty) {
					this.startChunkedCacheRebuild();
				}
				this.scheduleRedraw();
			}
		});

		this.registerDomEvent(
			this.canvas,
			'wheel',
			(e: WheelEvent) => {
				e.preventDefault();
				this.updateRect();
				const local: Vec2 = this.screenToLocal(e.clientX, e.clientY);
				const factor: number = e.deltaY < 0 ? 1.08 : 1 / 1.08;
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
			)
				return;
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
		this.cancelCacheRebuild();
		if (this.saveTimer !== null) {
			window.clearTimeout(this.saveTimer);
			this.saveTimer = null;
			await this.flushSaveNow();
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
		this.cancelCacheRebuild();
		const size = 1500;
		this.cacheMinX = -size / 2;
		this.cacheMinY = -size / 2;
		this.cacheW = size;
		this.cacheH = size;
		this.cache = this.makeCache(size, size);
		this.cacheCtx = get2dContext(this.cache);
		this.cacheDirty = false;
	}

	private cancelCacheRebuild(): void {
		if (this.cacheRebuildRafId !== null) {
			window.cancelAnimationFrame(this.cacheRebuildRafId);
			this.cacheRebuildRafId = null;
		}
		this.cacheRebuildStarted = false;
	}

	private startChunkedCacheRebuild(): void {
		this.cancelCacheRebuild();
		this.cacheDirty = true;
		this.cacheRebuildIndex = 0;
		this.cacheRebuildMinX = Infinity;
		this.cacheRebuildMinY = Infinity;
		this.cacheRebuildMaxX = -Infinity;
		this.cacheRebuildMaxY = -Infinity;
		this.cacheRebuildStarted = false;

		if (this.strokes.length === 0) {
			this.initCache();
			return;
		}

		this.cacheRebuildRafId = window.requestAnimationFrame(this.stepCacheRebuild);
	}

	private stepCacheRebuild = (): void => {
		this.cacheRebuildRafId = null;

		if (!this.cacheRebuildStarted) {
			for (const entry of this.strokes) {
				if (entry.minX < this.cacheRebuildMinX) this.cacheRebuildMinX = entry.minX;
				if (entry.minY < this.cacheRebuildMinY) this.cacheRebuildMinY = entry.minY;
				if (entry.maxX > this.cacheRebuildMaxX) this.cacheRebuildMaxX = entry.maxX;
				if (entry.maxY > this.cacheRebuildMaxY) this.cacheRebuildMaxY = entry.maxY;
			}

			const size = 1500;
			this.cacheMinX = -size / 2;
			this.cacheMinY = -size / 2;
			this.cacheW = size;
			this.cacheH = size;
			this.cache = this.makeCache(size, size);
			this.cacheCtx = get2dContext(this.cache);

			const margin: number = Math.max(12, this.plugin.settings.strokeWidth + 8);
			if (Number.isFinite(this.cacheRebuildMinX)) {
				this.ensureCacheCovers(
					this.cacheRebuildMinX - margin,
					this.cacheRebuildMinY - margin,
					this.cacheRebuildMaxX + margin,
					this.cacheRebuildMaxY + margin,
				);
			}
			this.cacheRebuildStarted = true;
		}

		const budgetMs = 6;
		const startTime = performance.now();

		while (this.cacheRebuildIndex < this.strokes.length) {
			const entry = this.strokes[this.cacheRebuildIndex];
			this.cacheRebuildIndex += 1;
			if (entry) {
				this.drawStrokeIntoCache(entry.points);
			}
			if (performance.now() - startTime >= budgetMs) {
				break;
			}
		}

		if (this.cacheRebuildIndex < this.strokes.length) {
			this.cacheRebuildRafId = window.requestAnimationFrame(this.stepCacheRebuild);
		} else {
			this.cacheDirty = false;
			this.cacheRebuildStarted = false;
			this.scheduleRedraw();
		}
	};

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

	private getStrokePathLength(points: readonly Point[]): number {
		let total = 0;
		for (let i = 1; i < points.length; i++) {
			const prev = points[i - 1];
			const curr = points[i];
			if (prev && curr) {
				total += Math.hypot(curr.x - prev.x, curr.y - prev.y);
			}
		}
		return total;
	}

	private spacePoints(points: readonly Point[], minSpacing = 1.5): Point[] {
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
			Math.hypot(lastRaw.x - lastSpaced.x, lastRaw.y - lastSpaced.y) > 0.2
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
		const spaced: Point[] = this.spacePoints(points, 1.5);
		const len: number = spaced.length;
		if (len === 0) return [];

		const first: Point | undefined = spaced[0];
		if (!first) return [];
		if (len === 1) {
			return [
				{
					x: first.x,
					y: first.y,
					pressure: Math.max(first.pressure, 0.55),
				},
			];
		}

		const last: Point | undefined = spaced[len - 1];
		if (!last) {
			return [{ x: first.x, y: first.y, pressure: first.pressure }];
		}

		if (len === 2) {
			return [
				{ x: first.x, y: first.y, pressure: first.pressure },
				{
					x: (first.x + last.x) / 2,
					y: (first.y + last.y) / 2,
					pressure: (first.pressure + last.pressure) / 2,
				},
				{ x: last.x, y: last.y, pressure: last.pressure },
			];
		}

		const samples: Point[] = [{ x: first.x, y: first.y, pressure: first.pressure }];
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

			const steps = 4;
			for (let s = 0; s < steps; s++) {
				const t: number = s / steps;
				const inv: number = 1 - t;
				const x: number =
					inv * inv * mid1x + 2 * inv * t * curr.x + t * t * mid2x;
				const y: number =
					inv * inv * mid1y + 2 * inv * t * curr.y + t * t * mid2y;
				const pressure: number = inv * pStart + t * pEnd;
				samples.push({ x, y, pressure });
			}
		}
		samples.push({ x: last.x, y: last.y, pressure: last.pressure });
		return samples;
	}

	private renderStroke(
		ctx: CanvasRenderingContext2D,
		points: readonly Point[],
	): void {
		if (points.length === 0) return;

		ctx.save();
		ctx.fillStyle = this.strokeColor;
		ctx.strokeStyle = this.strokeColor;
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';

		const totalLen: number = this.getStrokePathLength(points);

		if (points.length === 1 || totalLen < 2.5) {
			let maxPressure = 0;
			let sumX = 0;
			let sumY = 0;
			for (const p of points) {
				sumX += p.x;
				sumY += p.y;
				if (p.pressure > maxPressure) maxPressure = p.pressure;
			}
			const cx: number = sumX / points.length;
			const cy: number = sumY / points.length;
			const dotPressure: number = Math.max(maxPressure, 0.6);
			const radius: number = Math.max(1.4, this.getLineWidth(dotPressure) / 2);

			ctx.beginPath();
			ctx.arc(cx, cy, radius, 0, Math.PI * 2);
			ctx.fill();
			ctx.restore();
			return;
		}

		const samples: Point[] = this.buildXournalSamples(points);
		if (samples.length === 0) {
			ctx.restore();
			return;
		}

		if (samples.length === 1) {
			const p = samples[0];
			if (p) {
				ctx.beginPath();
				ctx.arc(
					p.x,
					p.y,
					Math.max(1.4, this.getLineWidth(p.pressure) / 2),
					0,
					Math.PI * 2,
				);
				ctx.fill();
			}
			ctx.restore();
			return;
		}

		for (let i = 1; i < samples.length; i++) {
			const p0 = samples[i - 1];
			const p1 = samples[i];
			if (!p0 || !p1) continue;

			const avgPressure: number = (p0.pressure + p1.pressure) / 2;
			ctx.lineWidth = this.getLineWidth(avgPressure);
			ctx.beginPath();
			ctx.moveTo(p0.x, p0.y);
			ctx.lineTo(p1.x, p1.y);
			ctx.stroke();
		}

		ctx.restore();
	}

	private clearAll(): void {
		this.strokes = [];
		this.current = null;
		this.offsetX = 0;
		this.offsetY = 0;
		this.initCache();
		this.scheduleAutoSaveIfLinked();
		this.scheduleRedraw();
	}

	private eraseAt(worldX: number, worldY: number): void {
		if (!this.isAtBaseZoom() || this.isEffectivePanActive()) return;

		const margin: number = this.eraserRadius + this.plugin.settings.strokeWidth;
		const r2: number = this.eraserRadius * this.eraserRadius;
		const initialLen: number = this.strokes.length;

		this.strokes = this.strokes.filter((entry: StrokeEntry) => {
			if (
				worldX < entry.minX - margin ||
				worldX > entry.maxX + margin ||
				worldY < entry.minY - margin ||
				worldY > entry.maxY + margin
			) {
				return true;
			}

			const stroke = entry.points;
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
			this.cacheDirty = true;
			this.scheduleAutoSaveIfLinked();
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
			this.startChunkedCacheRebuild();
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

		const shouldPan =
			e.button === 1 || (this.isEffectivePanActive() && e.button === 0);

		if (shouldPan) {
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
			this.syncCursorAndZoomUi();
			this.safeSetPointerCapture(e.pointerId);
			this.scheduleRedraw();
			return;
		}

		if (!this.isAtBaseZoom()) {
			return;
		}

		if (this.isEraserPointerEvent(e)) {
			e.preventDefault();
			this.activePointerId = e.pointerId;
			this.activePointerType = e.pointerType;
			this.isDrawing = false;
			this.isPanning = false;
			this.current = null;
			this.isEraserPointerActive = true;
			this.syncEraserVisualState();
			if (e.pressure > 0) {
				const pt: Point = this.screenToWorld(
					e.clientX,
					e.clientY,
					e.pressure,
					true,
				);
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
			const dx: number = (e.clientX - this.panPrevX) / this.zoom;
			const dy: number = (e.clientY - this.panPrevY) / this.zoom;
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
			this.current = null;
			this.isEraserPointerActive = false;
			this.syncEraserVisualState();
			return;
		}

		const pointerEraserNow: boolean = this.isEraserPointerEvent(e);
		const eraserChanged = this.isEraserPointerActive !== pointerEraserNow;
		this.isEraserPointerActive = pointerEraserNow;
		if (eraserChanged) {
			this.syncEraserVisualState();
			if (!pointerEraserNow && this.cacheDirty && this.cacheRebuildRafId === null) {
				this.startChunkedCacheRebuild();
			}
		}

		if (this.isEraserEngaged()) {
			this.isDrawing = false;
			this.current = null;
			const isTouching: boolean = e.pressure > 0;
			if (isTouching) {
				const pt: Point = this.screenToWorld(e.clientX, e.clientY, e.pressure);
				this.eraseAt(pt.x, pt.y);
			}
			this.scheduleRedraw();
			return;
		}

		if (!this.isDrawing || !this.current) {
			if (eraserChanged) {
				this.scheduleRedraw();
			}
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

		if (this.isDrawing) {
			this.isDrawing = false;
			if (this.current && this.current.length > 0 && this.isAtBaseZoom()) {
				this.commitStroke(this.current);
			}
			this.current = null;
			this.scheduleRedraw();
		}

		if (this.cacheDirty && this.cacheRebuildRafId === null) {
			this.startChunkedCacheRebuild();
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
			// Ignore if pointer is no longer active on target
		}
	}

	private safeReleasePointerCapture(pointerId: number): void {
		try {
			if (this.canvas.hasPointerCapture(pointerId)) {
				this.canvas.releasePointerCapture(pointerId);
			}
		} catch {
			// Ignore if already released
		}
	}

	private commitStroke(points: Point[]): void {
		const bounds = computeStrokeBounds(points);
		const r: number = Math.max(12, this.plugin.settings.strokeWidth + 8);
		this.ensureCacheCovers(
			bounds.minX - r,
			bounds.minY - r,
			bounds.maxX + r,
			bounds.maxY + r,
		);
		this.drawStrokeIntoCache(points);
		this.strokes.push({ points, ...bounds });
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

		const startX: number = Math.floor(viewX0 / minorStep) * minorStep;
		const startY: number = Math.floor(viewY0 / minorStep) * minorStep;

		ctx.save();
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
		const scale: number = dpr * this.zoom;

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

		const cssW: number = this.canvas.width / dpr;
		const cssH: number = this.canvas.height / dpr;
		const viewW: number = cssW / this.zoom;
		const viewH: number = cssH / this.zoom;
		const viewX0: number = -this.offsetX;
		const viewY0: number = -this.offsetY;
		const viewX1: number = viewX0 + viewW;
		const viewY1: number = viewY0 + viewH;

		this.drawGrid(ctx, viewX0, viewY0, viewX1, viewY1);

		if (this.cacheDirty) {
			for (const entry of this.strokes) {
				if (
					entry.maxX < viewX0 ||
					entry.minX > viewX1 ||
					entry.maxY < viewY0 ||
					entry.minY > viewY1
				) {
					continue;
				}
				this.renderStroke(ctx, entry.points);
			}
		} else {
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
		}

		if (this.current) {
			this.renderStroke(ctx, this.current);
		}

		if (this.hoverPos && !this.isPanning && this.isEraserEngaged()) {
			ctx.save();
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