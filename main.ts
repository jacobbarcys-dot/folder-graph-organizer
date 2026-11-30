import {
	App,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	TFolder,
	normalizePath,
	type SettingDefinitionItem,
} from "obsidian";

interface FolderGraphSettings {
	backlinkProperty: string;
	indexTag: string;
	linkSubfolders: boolean;
	linkCanvases: boolean;
	autoLinkOnCreate: boolean;
}

const DEFAULT_SETTINGS: FolderGraphSettings = {
	backlinkProperty: "up",
	indexTag: "folder-index",
	linkSubfolders: true,
	linkCanvases: true,
	autoLinkOnCreate: true,
};

const COLOR_COUNT = 8;

export default class FolderGraphPlugin extends Plugin {
	settings: FolderGraphSettings;

	async onload() {
		await this.loadSettings();
		this.addRibbonIcon("git-fork", "Folder Graph Organizer", () => {
			new FolderGraphModal(this.app, this).open();
		});
		this.addCommand({ id: "create-folder-index", name: "Create index note for current folder", callback: () => this.createIndexForActiveFolder() });
		this.addCommand({ id: "scan-and-link-vault", name: "Scan vault and link all notes to folder indexes", callback: () => this.scanAndLinkVault() });
		this.addCommand({ id: "create-all-indexes", name: "Create index notes for all folders", callback: () => this.createAllFolderIndexes() });
		this.addCommand({ id: "open-dashboard", name: "Open Folder Graph dashboard", callback: () => new FolderGraphModal(this.app, this).open() });
		if (this.settings.autoLinkOnCreate) {
			this.registerEvent(this.app.vault.on("create", async (file) => {
				if (file instanceof TFile) {
					if (file.extension === "md") await this.autoLinkNewNote(file);
					else if (file.extension === "canvas" && this.settings.linkCanvases) await this.autoLinkNewCanvas(file);
				}
			}));
		}
		this.addSettingTab(new FolderGraphSettingTab(this.app, this));
	}

	async loadSettings() {
		const data = (await this.loadData()) as Partial<FolderGraphSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
	}
	async saveSettings() { await this.saveData(this.settings); }

	isIndexNote(file: TFile): boolean {
		return file.parent !== null && file.basename === file.parent.name;
	}
	getIndexNotePath(folder: TFolder): string {
		return normalizePath(`${folder.path}/${folder.name}.md`);
	}
	getFolderColorId(folderName: string): number {
		let hash = 0;
		for (let i = 0; i < folderName.length; i++) { hash = (hash << 5) - hash + folderName.charCodeAt(i); hash |= 0; }
		return Math.abs(hash) % COLOR_COUNT + 1;
	}
	async getOrCreateIndexNote(folder: TFolder): Promise<TFile> {
		const path = this.getIndexNotePath(folder);
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) return existing;
		if (existing) throw new Error(`Cannot create index note: ${path} already exists and is not a file.`);
		const file = await this.app.vault.create(path, this.buildIndexNoteContent(folder));
		new Notice(`Created index note for: ${folder.name}`);
		return file;
	}
	buildIndexNoteContent(folder: TFolder): string {
		const tag = this.settings.indexTag;
		const colorId = this.getFolderColorId(folder.name);
		const colorTag = `folder-color-${colorId}`;
		const parent = folder.parent;
		const upLink = parent && parent.path !== "/" ? `${this.settings.backlinkProperty}:: [[${parent.name}]]\n\n` : "";
		return `---\ntags:\n  - ${tag}\n  - ${colorTag}\ncssclass: folder-index\n---\n\n${upLink}# ${folder.name}\n\n> Index note for the **${folder.name}** folder.\n\n## Notes\n\n## Subfolders\n\n## Canvases\n\n`;
	}
	async createIndexForActiveFolder() {
		const active = this.app.workspace.getActiveFile();
		if (!active) { new Notice("No active file. Open a note first."); return; }
		const folder = active.parent;
		if (!folder) { new Notice("Could not determine folder."); return; }
		await this.getOrCreateIndexNote(folder);
		await this.linkFolderContentsToIndex(folder);
	}
	async createAllFolderIndexes() {
		const folders = this.getAllFolders(); let created = 0;
		for (const folder of folders) {
			if (folder.path === "/") continue;
			const path = this.getIndexNotePath(folder);
			if (!this.app.vault.getAbstractFileByPath(path)) { await this.getOrCreateIndexNote(folder); created++; }
		}
		new Notice(`Created ${created} index note(s).`);
	}
	async scanAndLinkVault() {
		const folders = this.getAllFolders(); let linked = 0;
		const sorted = folders.filter((f) => f.path !== "/").sort((a, b) => b.path.split("/").length - a.path.split("/").length);
		for (const folder of sorted) {
			const notes = this.getNotesInFolder(folder);
			const canvases = this.getCanvasesInFolder(folder);
			const subfolders = this.getSubfolders(folder);
			if (notes.length === 0 && canvases.length === 0 && subfolders.length === 0) continue;
			await this.getOrCreateIndexNote(folder);
			const count = await this.linkFolderContentsToIndex(folder);
			linked += count;
		}
		new Notice(`Done! Linked ${linked} item(s) to their folder indexes.`);
	}
	async linkFolderContentsToIndex(folder: TFolder): Promise<number> {
		const indexPath = this.getIndexNotePath(folder);
		const indexFile = this.app.vault.getAbstractFileByPath(indexPath);
		if (!(indexFile instanceof TFile)) return 0;
		let count = 0;
		const notes = this.getNotesInFolder(folder).filter((f) => f.path !== indexPath);
		for (const note of notes) {
			if (await this.addBacklinkToNote(note, folder)) count++;
			await this.addItemToIndex(indexFile, note.basename, "Notes");
		}
		if (this.settings.linkCanvases) {
			for (const canvas of this.getCanvasesInFolder(folder)) { await this.addCanvasLinkToIndex(indexFile, canvas); count++; }
		}
		if (this.settings.linkSubfolders) {
			for (const sub of this.getSubfolders(folder)) {
				const subIndex = await this.getOrCreateIndexNote(sub);
				await this.addBacklinkToNote(subIndex, folder);
				await this.addItemToIndex(indexFile, subIndex.basename, "Subfolders");
				count++;
			}
		}
		return count;
	}
	async addBacklinkToNote(file: TFile, folder: TFolder): Promise<boolean> {
		const linkTarget = folder.name;
		const prop = this.settings.backlinkProperty;
		const linkText = `[[${linkTarget}]]`;
		const content = await this.app.vault.read(file);
		if (content.includes(linkText)) return false;
		let newContent: string;
		if (content.startsWith("---")) {
			const end = content.indexOf("---", 3);
			if (end !== -1) {
				const frontmatter = content.slice(0, end);
				const rest = content.slice(end);
				if (!frontmatter.includes(`${prop}:`)) { newContent = `${frontmatter}${prop}:: ${linkText}\n${rest}`; } else { return false; }
			} else { newContent = `${prop}:: ${linkText}\n\n${content}`; }
		} else { newContent = `${prop}:: ${linkText}\n\n${content}`; }
		await this.app.vault.modify(file, newContent);
		return true;
	}
	async addCanvasLinkToIndex(indexFile: TFile, canvas: TFile) {
		const content = await this.app.vault.read(indexFile);
		// Must include .canvas extension so Obsidian links to the canvas file, not a new .md
		const link = `[[${canvas.name}]]`;
		if (content.includes(link)) return;
		if (content.includes("## Canvases")) {
			await this.app.vault.modify(indexFile, content.replace("## Canvases", `## Canvases\n- ${link}`));
		} else { await this.app.vault.modify(indexFile, content + `\n- ${link}\n`); }
	}
	async addItemToIndex(indexFile: TFile, basename: string, section: string) {
		const content = await this.app.vault.read(indexFile);
		const link = `[[${basename}]]`;
		if (content.includes(link)) return;
		const header = `## ${section}`;
		if (content.includes(header)) {
			await this.app.vault.modify(indexFile, content.replace(header, `${header}\n- ${link}`));
		} else { await this.app.vault.modify(indexFile, content + `\n- ${link}\n`); }
	}
	async autoLinkNewNote(file: TFile) {
		if (this.isIndexNote(file)) return;
		const folder = file.parent;
		if (!folder || folder.path === "/") return;
		window.setTimeout(() => {
			void (async () => {
				const indexPath = this.getIndexNotePath(folder);
				const indexFile = this.app.vault.getAbstractFileByPath(indexPath);
				if (indexFile instanceof TFile) { await this.addBacklinkToNote(file, folder); await this.addItemToIndex(indexFile, file.basename, "Notes"); }
			})();
		}, 500);
	}
	async autoLinkNewCanvas(file: TFile) {
		const folder = file.parent;
		if (!folder || folder.path === "/") return;
		window.setTimeout(() => {
			void (async () => {
				const indexPath = this.getIndexNotePath(folder);
				const indexFile = this.app.vault.getAbstractFileByPath(indexPath);
				if (indexFile instanceof TFile) await this.addCanvasLinkToIndex(indexFile, file);
			})();
		}, 500);
	}
	getAllFolders(): TFolder[] {
		const folders: TFolder[] = [];
		const recurse = (folder: TFolder) => { folders.push(folder); folder.children.forEach((child) => { if (child instanceof TFolder) recurse(child); }); };
		recurse(this.app.vault.getRoot());
		return folders;
	}
	getNotesInFolder(folder: TFolder): TFile[] { return folder.children.filter((f): f is TFile => f instanceof TFile && f.extension === "md"); }
	getCanvasesInFolder(folder: TFolder): TFile[] { return folder.children.filter((f): f is TFile => f instanceof TFile && f.extension === "canvas"); }
	getSubfolders(folder: TFolder): TFolder[] { return folder.children.filter((f): f is TFolder => f instanceof TFolder); }
	getFolderStats() {
		return this.getAllFolders().filter((f) => f.path !== "/").map((folder) => {
			const indexPath = this.getIndexNotePath(folder);
			const hasIndex = !!this.app.vault.getAbstractFileByPath(indexPath);
			const colorId = this.getFolderColorId(folder.name);
			return { folder: folder.name, path: folder.path, noteCount: this.getNotesInFolder(folder).length, canvasCount: this.getCanvasesInFolder(folder).length, subfolderCount: this.getSubfolders(folder).length, hasIndex, depth: folder.path.split("/").length, colorId };
		});
	}
}

class FolderGraphModal extends Modal {
	plugin: FolderGraphPlugin;
	constructor(app: App, plugin: FolderGraphPlugin) { super(app); this.plugin = plugin; }
	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("folder-graph-modal");
		const header = contentEl.createDiv("fgm-header");
		header.createEl("h2", { text: "Folder Graph Organizer" });
		header.createEl("p", { text: "Organize your vault so each folder becomes a cluster in graph view.", cls: "fgm-subtitle" });
		const stats = this.plugin.getFolderStats();
		const statsGrid = contentEl.createDiv("fgm-stats-grid");
		this.statCard(statsGrid, String(stats.length), "Total Folders");
		this.statCard(statsGrid, String(stats.filter((s) => s.hasIndex).length), "Have Index Notes");
		this.statCard(statsGrid, String(stats.reduce((sum, s) => sum + s.noteCount, 0)), "Notes");
		this.statCard(statsGrid, String(stats.reduce((sum, s) => sum + s.canvasCount, 0)), "Canvases");
		const actions = contentEl.createDiv("fgm-actions");
		actions.createEl("h3", { text: "Actions" });
		const btnRow = actions.createDiv("fgm-btn-row");
		const btnAll = btnRow.createEl("button", { text: "Create All Index Notes", cls: "fgm-btn fgm-btn-primary" });
		btnAll.onclick = async () => { await this.plugin.createAllFolderIndexes(); this.onOpen(); };
		const btnScan = btnRow.createEl("button", { text: "Scan & Link Everything", cls: "fgm-btn fgm-btn-secondary" });
		btnScan.onclick = async () => { await this.plugin.scanAndLinkVault(); this.onOpen(); };
		const btnCurrent = btnRow.createEl("button", { text: "Index Current Folder", cls: "fgm-btn fgm-btn-ghost" });
		btnCurrent.onclick = async () => { await this.plugin.createIndexForActiveFolder(); this.onOpen(); };
		if (stats.length > 0) {
			const listSection = contentEl.createDiv("fgm-folder-list");
			listSection.createEl("h3", { text: "Folder Status" });
			const table = listSection.createEl("table", { cls: "fgm-table" });
			const thead = table.createEl("thead").createEl("tr");
			["", "Folder", "Notes", "Canvas", "Sub", "Index", ""].forEach((h) => thead.createEl("th", { text: h }));
			const tbody = table.createEl("tbody");
			stats.forEach((stat) => {
				const row = tbody.createEl("tr");
				const indent = "\xA0\xA0".repeat(Math.max(0, stat.depth - 1));
				row.createEl("td").createSpan({ cls: `fgm-color-swatch fgm-color-${stat.colorId}` });
				row.createEl("td", { text: indent + stat.path, cls: "fgm-path" });
				row.createEl("td", { text: String(stat.noteCount), cls: "fgm-center" });
				row.createEl("td", { text: String(stat.canvasCount), cls: "fgm-center" });
				row.createEl("td", { text: String(stat.subfolderCount), cls: "fgm-center" });
				row.createEl("td", { cls: "fgm-center" }).createSpan({ text: stat.hasIndex ? "✓" : "✗", cls: stat.hasIndex ? "fgm-ok" : "fgm-missing" });
				const actionCell = row.createEl("td");
				if (!stat.hasIndex) {
					const btn = actionCell.createEl("button", { text: "Create", cls: "fgm-btn fgm-btn-xs" });
					btn.onclick = async () => {
						const folder = this.app.vault.getAbstractFileByPath(stat.path);
						if (folder instanceof TFolder) { await this.plugin.getOrCreateIndexNote(folder); await this.plugin.linkFolderContentsToIndex(folder); this.onOpen(); }
					};
				}
			});
		}
		const tip = contentEl.createDiv("fgm-callout");
		tip.createEl("strong", { text: "Graph View tip: " });
		tip.createSpan({ text: `In Graph View → Groups, add groups for tag:${this.plugin.settings.indexTag} to highlight all hubs, or add groups for tag:folder-color-1 through tag:folder-color-8 to give each folder cluster its own distinct color.` });
	}
	statCard(container: HTMLElement, value: string, label: string) {
		const card = container.createDiv("fgm-stat-card");
		card.createDiv({ text: value, cls: "fgm-stat-value" });
		card.createDiv({ text: label, cls: "fgm-stat-label" });
	}
	onClose() { this.contentEl.empty(); }
}

const SETTING_TEXTS = {
	backlinkProperty: { name: "Backlink property name", desc: "The inline property used to link notes back to their folder index" },
	indexTag: { name: "Index note tag", desc: "Tag applied to all index notes (use in graph view group filters)" },
	linkSubfolders: { name: "Link subfolders to parent", desc: "Each subfolder's index note gets an up:: link to its parent folder's index, connecting the clusters in graph view" },
	linkCanvases: { name: "Link canvas files", desc: "Canvas files in a folder get listed in that folder's index note" },
	autoLinkOnCreate: { name: "Auto-link new files", desc: "Automatically link newly created notes and canvases to their folder index" },
	colorHeading: "Graph view color groups",
	colorIntro: "Each folder index is tagged with folder-color-1 through folder-color-8 (assigned by folder name). To color them in graph view:",
	colorSteps: [
		'Open graph view → click the sliders icon → "Groups"',
		"Add a group, set query to: tag:folder-color-1",
		"Pick a color, repeat for folder-color-2 through folder-color-8",
	],
};

function buildColorHelp(el: HTMLElement | DocumentFragment) {
	el.createEl("p", { text: SETTING_TEXTS.colorIntro });
	const ol = el.createEl("ol");
	SETTING_TEXTS.colorSteps.forEach((step) => ol.createEl("li", { text: step }));
}

class FolderGraphSettingTab extends PluginSettingTab {
	plugin: FolderGraphPlugin;
	constructor(app: App, plugin: FolderGraphPlugin) { super(app, plugin); this.plugin = plugin; }

	// Obsidian 1.13+: declarative settings (shows up in settings search).
	getSettingDefinitions(): SettingDefinitionItem[] {
		const t = SETTING_TEXTS;
		return [
			{ ...t.backlinkProperty, control: { type: "text", key: "backlinkProperty", placeholder: "up", defaultValue: DEFAULT_SETTINGS.backlinkProperty } },
			{ ...t.indexTag, control: { type: "text", key: "indexTag", placeholder: "folder-index", defaultValue: DEFAULT_SETTINGS.indexTag } },
			{ ...t.linkSubfolders, control: { type: "toggle", key: "linkSubfolders", defaultValue: DEFAULT_SETTINGS.linkSubfolders } },
			{ ...t.linkCanvases, control: { type: "toggle", key: "linkCanvases", defaultValue: DEFAULT_SETTINGS.linkCanvases } },
			{ ...t.autoLinkOnCreate, control: { type: "toggle", key: "autoLinkOnCreate", defaultValue: DEFAULT_SETTINGS.autoLinkOnCreate } },
			{
				type: "group",
				heading: t.colorHeading,
				items: [{ name: "How to color folder clusters", desc: createFragment((frag) => buildColorHelp(frag)), aliases: ["color", "graph", "groups"] }],
			},
		];
	}

	getControlValue(key: string): unknown {
		return this.plugin.settings[key as keyof FolderGraphSettings];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		const settings = this.plugin.settings as unknown as Record<string, unknown>;
		const fallback = (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[key];
		// Empty text falls back to the default, as before.
		settings[key] = typeof fallback === "string" && !value ? fallback : value;
		await this.plugin.saveSettings();
	}

	// Fallback for Obsidian versions older than 1.13.
	display(): void {
		const { containerEl } = this;
		const t = SETTING_TEXTS;
		const s = this.plugin.settings;
		containerEl.empty();
		new Setting(containerEl).setName(t.backlinkProperty.name).setDesc(t.backlinkProperty.desc).addText((text) => text.setPlaceholder("up").setValue(s.backlinkProperty).onChange(async (value) => { await this.setControlValue("backlinkProperty", value); }));
		new Setting(containerEl).setName(t.indexTag.name).setDesc(t.indexTag.desc).addText((text) => text.setPlaceholder("folder-index").setValue(s.indexTag).onChange(async (value) => { await this.setControlValue("indexTag", value); }));
		new Setting(containerEl).setName(t.linkSubfolders.name).setDesc(t.linkSubfolders.desc).addToggle((toggle) => toggle.setValue(s.linkSubfolders).onChange(async (value) => { await this.setControlValue("linkSubfolders", value); }));
		new Setting(containerEl).setName(t.linkCanvases.name).setDesc(t.linkCanvases.desc).addToggle((toggle) => toggle.setValue(s.linkCanvases).onChange(async (value) => { await this.setControlValue("linkCanvases", value); }));
		new Setting(containerEl).setName(t.autoLinkOnCreate.name).setDesc(t.autoLinkOnCreate.desc).addToggle((toggle) => toggle.setValue(s.autoLinkOnCreate).onChange(async (value) => { await this.setControlValue("autoLinkOnCreate", value); }));
		new Setting(containerEl).setName(t.colorHeading).setHeading();
		buildColorHelp(containerEl.createDiv("fgm-settings-info"));
	}
}
