/*
 *  =================================================================
 *
 *    02.12.26   <--  Date of Last Modification.
 *                   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~
 *  --------------------------------------------------------------------------
 *
 *  **** Module  :  webcoot.ts  (built to webcoot.js)
 *       ~~~~~~~~~
 *  **** Project :  jsCoFE - javascript-based Cloud Front End
 *       ~~~~~~~~~
 *  **** Content :  WebCoot JS support
 *       ~~~~~~~~~
 *
 *  (C) E. Krissinel, F. Rodriguez, C. Degut 2023-2024
 *
 *  =================================================================
 *
 *  Loaded after moorhen.js, which defines the `moorhen` global, by both jsCoFE host pages:
 *   - webcoot.html: jsCoFE calls the global `runWebCoot(params)`, from
 *       common.tasks.webcoot.js (model building), or
 *       jsrview.viewer.js:startWebCoot (job report buttons, 'view'/'view-update' modes);
 *   - webcoot_viewer.html (replaces the GemmiMol viewer): the page calls the global
 *       `runWebCootViewer(params)` with its template parameters.
 *  Both start Moorhen the same way (launchApp) and load an InputFile list (loadInputFiles).
 *  Moorhen's assets are found next to this script (<prefix>/MoorhenAssets).
 */

import type * as MoorhenBundle from "./ccp4cloud";
import type { CloudBackup, CloudExitData, CloudViewData, MoorhenInstance, MtzMapRequest, StoredPreferences } from "./ccp4cloud";

// the `moorhen` global (moorhen.js) is declared in moorhen-global.d.ts
declare global {
    interface Window {
        runWebCoot: typeof runWebCoot;
        runWebCootViewer: typeof runWebCootViewer;
    }
}

/** Input files, as built by common.tasks.webcoot.js and jsrview.viewer.js, or by runWebCootViewer */
type InputFile =
    | { type: "ligand"; url: string; codes: string[] } // dictionary; codes: monomers to create ([] = register only)
    | { type: "pdb"; url: string; name?: string } // structure, the molecule is named 'name' (default: the file name)
    | { type: "mtz"; url: string; maps?: MtzMapRequest[] } // all maps read from one MTZ file (none: Moorhen detects them)
    | { type: "map"; url: string; isDifference?: boolean } // CCP4 map
    | { type: "legend"; args: string[] }; // sent by jsrview.viewer.js, not shown

type WebCootParams = {
    mode?: string; // 'view...' modes open Moorhen view-only, without backups
    inputFiles: InputFile[];
    interval?: number;
    no_data_msg?: string;
    preferences?: StoredPreferences | null;
    sf_meta: unknown;
    viewSettings?: Partial<CloudViewData> | null; // view_settings.json saved on a previous exit
    wdirURL?: string;
};

/** webcoot_viewer.html's template parameters; empty strings are ignored (jsCoFE fills every one) */
type WebCootViewerParams = {
    xyz_uri?: string; // structure (.pdb / .mmcif)
    lib_uri?: string; // ligand dictionary (.cif), registered as a whole
    ligands?: string[]; // custom ligand codes in lib_uri (GemmiMol needed them; Moorhen does not)
    map_uri?: string; // CCP4 map
    diffmap_uri?: string; // CCP4 difference map
    mtz_uri?: string; // MTZ file
    mapLabels?: string; // "F,PHI,F,PHI,...", see mtzMaps
};

/** What launchApp sets up besides the files: runWebCoot has a jsCoFE job behind it, runWebCootViewer does not */
type LaunchOptions = {
    viewOnly: boolean; // view-only Moorhen, no backups
    jobHost: boolean; // preferences import/saving and the Exit menu entry (saves the model to the job)
};

type SavedFile = { fpath: string; data: string; report?: boolean };

const rootId = "root";
let sf_meta: unknown = null;

// The pages are about:srcdoc / about:blank iframes written by jsCoFE: resolve URLs against document.baseURI
// (window.location can't be used). Absolute URLs also keep Moorhen's loaders on `fetch`.
function absoluteURL(url: string): string {
    return new URL(url, document.baseURI).href;
}

// <prefix>: the folder of this script, js-lib/webCoot (document.currentScript is only set while it first runs)
const scriptURL = (document.currentScript as HTMLScriptElement | null)?.src || absoluteURL("js-lib/webCoot/webcoot.js");
const prefix = new URL(".", scriptURL).href;
const urlPrefix = prefix + "MoorhenAssets";
// the jsCoFE server maps this path to $CLIBD_MON (CCP4 monomer library), see server.fe.communicate.js
const monomerLibrary = prefix + "MoorhenAssets/monomers";

let BACKUPS: CloudBackup[] = [];
const backupsFPath = "backups/backups.json";
const backupFPrefix = "backups/backup_";

let moorhenInstance: MoorhenInstance | null = null;

// post received in cofe.communication.js:onWindowMessage(...)
function postToParent(message: object): void {
    window.parent.postMessage(message, window.location as unknown as string);
}

function saveBackupList(): void {
    const bcopy = BACKUPS.map(backup => {
        const obj = JSON.parse(JSON.stringify(backup));
        if (obj.data && obj.data.length > 100) obj.data = null;
        return obj;
    });
    postToParent({
        command: "saveFiles",
        files: [{ fpath: backupsFPath, data: JSON.stringify(bcopy) }],
        confirm: false,
        meta: sf_meta,
    });
}

function exitCallback(resData: CloudExitData): void {
    // molData entries ({ molName, pdbData, mmcifData, isMRSearchModel }) are passed on as they are
    const files: (SavedFile | CloudExitData["molData"][number])[] = [
        { fpath: "view_settings.json", data: JSON.stringify(resData.viewData), report: false },
        ...resData.molData,
    ];
    postToParent({
        command: "saveFiles",
        files: files,
        confirm: "model",
        meta: sf_meta,
    });
}

function savePreferencesCallback(preferences: StoredPreferences): void {
    postToParent({
        command: "saveWebCootPreferences",
        data: JSON.parse(JSON.stringify(preferences)),
    });
}

async function saveBackupCallback(obj: CloudBackup): Promise<void> {
    if (obj.data.length > 100)
        postToParent({
            command: "saveFiles",
            files: [{ fpath: backupFPrefix + obj.serNo, data: obj.data }],
            confirm: obj.type,
            meta: sf_meta,
        });
    BACKUPS.push(obj);
    saveBackupList();
}

async function loadBackupCallback(serNo: string | number): Promise<CloudBackup | undefined> {
    return BACKUPS.find(i => i.serNo === serNo);
}

async function removeBackupCallback(serNo: string | number): Promise<void> {
    BACKUPS = BACKUPS.filter(i => i.serNo !== serNo);
    saveBackupList();
}

async function loadBackupList(): Promise<CloudBackup[]> {
    return BACKUPS;
}

function fetchFile(
    furl: string,
    function_success: (text: string) => void,
    function_always: (() => void) | null,
    function_fail: ((errcode: string) => void) | null
): void {
    const oReq = new XMLHttpRequest();

    oReq.onload = () => {
        function_success(oReq.responseText);
        if (function_always) function_always();
    };

    oReq.onerror = () => {
        if (function_fail) function_fail("communication errors");
        if (function_always) function_always();
    };

    oReq.overrideMimeType("text/plain; charset=x-user-defined");
    oReq.timeout = 9999999;
    oReq.open("POST", furl, true);

    try {
        oReq.send(null);
    } catch (e) {
        if (function_fail) function_fail("general error");
    }
}

function onWindowMessage(event: MessageEvent): void {
    const edata = event.data;
    if (edata.command == "call_exit") {
        onExit();
    } else if (edata.command) console.log(" signals back command=" + edata.command);
    else console.log(" signals back edata=" + edata);
}

window.addEventListener("message", onWindowMessage, false);

function fileName(url: string): string {
    return decodeURIComponent(new URL(absoluteURL(url)).pathname.split("/").pop() ?? "");
}

async function onExit(): Promise<void> {
    if (moorhenInstance) exitCallback(await moorhen.getCloudExitData(moorhenInstance));
}

async function loadInputFiles(instance: MoorhenInstance, inputFiles: InputFile[]): Promise<void> {
    // dictionaries first, so that the structures loaded afterwards can use them
    for (const f of inputFiles)
        if (f.type == "ligand")
            await moorhen.loadCloudDictionary(instance, absoluteURL(f.url), f.codes).catch(err => console.log(err));

    await Promise.all(
        inputFiles.map(f => {
            let load: Promise<unknown> | null = null;
            // without a name, the molecule / map is named after the file (Moorhen's default)
            if (f.type == "pdb") load = instance.files.loadFiles({ url: absoluteURL(f.url), name: f.name }, "cloud");
            else if (f.type == "mtz") load = instance.files.loadMtz(absoluteURL(f.url), f.maps, "cloud");
            else if (f.type == "map")
                load = instance.files.loadFiles({ url: absoluteURL(f.url), isDifference: !!f.isDifference }, "cloud");
            return load ? load.catch(err => console.log(err)) : null;
        })
    );
}

/*
 * 'view-update' mode (job report buttons of running jobs: Buccaneer, ModelCraft, FitWaters, SHELXE, CCP4Build).
 * The job rewrites its output files in place; every `interval` ms the structures and MTZ files are fetched again
 * and, when their contents changed, the molecule / maps are replaced in place (the view is kept).
 * The files may not exist yet when Moorhen opens, or be half-written when fetched: a file that cannot be
 * fetched or read is simply tried again on the next pass.
 */
type UpdatableInput = Extract<InputFile, { type: "pdb" } | { type: "mtz" }>;

type UpdateTracker = {
    input: UpdatableInput;
    uniqueIDs: string[]; // molecule / maps created from this input, empty until first loaded
    signature: string | null; // contents last loaded, see dataSignature
};

const defaultUpdateInterval = 5000;

/** Cheap change detector: length + FNV-1a hash of the bytes */
function dataSignature(data: Uint8Array): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < data.length; i++) {
        hash ^= data[i];
        hash = Math.imul(hash, 0x01000193);
    }
    return data.length + ":" + (hash >>> 0).toString(16);
}

async function fetchBytes(url: string): Promise<Uint8Array<ArrayBuffer>> {
    const response = await fetch(absoluteURL(url), { cache: "no-store" });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText} fetching ${url}`);
    return new Uint8Array(await response.arrayBuffer());
}

/** What updateInput did: nothing (unchanged, or closed by the user), first load, or replaced in place */
type UpdateResult = "none" | "loaded" | "replaced";

async function updateInput(instance: MoorhenInstance, tracker: UpdateTracker, data: Uint8Array<ArrayBuffer>): Promise<UpdateResult> {
    const signature = dataSignature(data);
    if (signature === tracker.signature) return "none";
    const f = tracker.input;

    if (tracker.uniqueIDs.length == 0) {
        // first time the file can be read: load it as loadInputFiles would, from the bytes already fetched
        const loaded =
            f.type == "pdb"
                ? await instance.files.loadFiles({ data, filename: fileName(f.url), name: f.name }, "cloud")
                : await instance.files.loadMtz(new File([data], fileName(f.url)), f.maps, "cloud");
        tracker.uniqueIDs = loaded.filter(item => item.type == (f.type == "pdb" ? "molecule" : "map")).map(item => item.uniqueID);
        if (tracker.uniqueIDs.length == 0) throw new Error(`nothing loaded from ${f.url}`);
        tracker.signature = signature;
        return "loaded";
    } else {
        // the molecule / maps still open (the user may have closed some), replaced in place: same IDs, view kept
        const open = tracker.uniqueIDs.filter(id => (f.type == "pdb" ? instance.getMolecule(id) : instance.getMap(id)));
        if (open.length == 0) return "none"; // all closed by the user
        for (const id of open) await instance.files.replace(id, data);
    }
    // only now: a failed load or replace is retried on the next pass
    tracker.signature = signature;
    return "replaced";
}

/*
 * Messages of running jobs, shown as persistent Moorhen snackbars (they replace MoorhenWrapper's legend toast):
 * - no_data_msg (e.g. "Waiting for results ..."), until the first structure or map is loaded;
 * - the legend file (e.g. CCP4Build's "Cycle 3: Nres=120 (80%), R/Rfree=..."), re-read on every pass.
 * Both are short HTML strings; snackbars show plain text.
 * A short "... updated" snackbar also flags each pass that replaced a structure or maps.
 */
const noDataTag = "cloud-no-data";
const legendTag = "cloud-legend";
const updatedTag = "cloud-updated";

function htmlToText(html: string): string {
    return (new DOMParser().parseFromString(html, "text/html").body.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** Show `message` (HTML) in a snackbar that stays (with a close button) until closed; a later one with the same tag replaces it */
function showStatus(instance: MoorhenInstance, tag: string, html: string): void {
    const message = htmlToText(html);
    if (message) instance.snackbar.enqueueSnackbar({ message, variant: "info", autoHide: false, tag });
}

function closeStatus(instance: MoorhenInstance, tag: string): void {
    instance.snackbar.closeSnackbarByTag({ tag });
}

function startUpdates(instance: MoorhenInstance, inputs: UpdatableInput[], interval: number, noDataMsg: string, legendURL: string | null): void {
    const trackers: UpdateTracker[] = inputs.map(input => ({ input, uniqueIDs: [], signature: null }));
    let waitingForData = !!noDataMsg;
    let legend: string | null = null;
    if (waitingForData) showStatus(instance, noDataTag, noDataMsg);

    const updateLegend = async () => {
        if (!legendURL) return;
        try {
            const text = new TextDecoder().decode(await fetchBytes(legendURL));
            if (text === legend) return;
            legend = text;
            showStatus(instance, legendTag, text);
        } catch (err) {
            // not written yet: keep the current message
        }
    };

    const pass = async () => {
        const legendDone = updateLegend();
        // one fetch per URL per pass: the map and difference map usually come from the same MTZ file
        const fetches = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
        for (const tracker of trackers) {
            const url = tracker.input.url;
            if (!fetches.has(url)) {
                const bytes = fetchBytes(url);
                bytes.catch(() => {}); // reported below, when awaited
                fetches.set(url, bytes);
            }
        }
        // molecules first, sequentially: Coot commands are queued anyway
        const ordered = [...trackers.filter(t => t.input.type == "pdb"), ...trackers.filter(t => t.input.type == "mtz")];
        const replaced = new Set<UpdatableInput["type"]>();
        for (const tracker of ordered) {
            try {
                if ((await updateInput(instance, tracker, await fetches.get(tracker.input.url)!)) == "replaced")
                    replaced.add(tracker.input.type);
            } catch (err) {
                console.log(`view-update: ${tracker.input.url} not updated (will retry)`, err);
            }
        }
        await legendDone;
        if (replaced.size > 0) {
            const what = replaced.has("pdb") && replaced.has("mtz") ? "Model and maps" : replaced.has("pdb") ? "Model" : "Maps";
            instance.snackbar.enqueueSnackbar({ message: what + " updated", variant: "success", autoHideDuration: 3000, tag: updatedTag });
        }
        if (waitingForData && trackers.some(t => t.uniqueIDs.length > 0)) {
            waitingForData = false;
            closeStatus(instance, noDataTag);
        }
        // the next pass starts once this one is done, so slow passes never overlap
        setTimeout(pass, interval);
    };
    pass();
}

/** Colour (0–1) of the extra MTZ maps, see showMainMapsOnly */
const extraMapColour = { r: 1.0, g: 0.843, b: 0.0 }; // gold

/**
 * Of the maps read from one MTZ file, only the 2Fo-Fc and Fo-Fc maps are shown: the first map and the first
 * difference map requested (jsCoFE lists 'map' and 'diff-map' first). Any other map (anomalous map, anomalous
 * substructure, ...) is loaded hidden and, if not a difference map, in gold: the user can show it from the map card.
 * Undefined maps (Moorhen detects them) are left as they are.
 */
function showMainMapsOnly(maps: MtzMapRequest[] | undefined): MtzMapRequest[] | undefined {
    let haveMap = false;
    let haveDiffMap = false;
    return maps?.map(map => {
        const isMain = map.isDifference ? !haveDiffMap : !haveMap;
        if (map.isDifference) haveDiffMap = true;
        else haveMap = true;
        if (isMain) return map;
        return { ...map, visible: false, style: map.isDifference ? map.style : { ...map.style, colour: extraMapColour } };
    });
}

async function launchApp(params: WebCootParams, options: LaunchOptions): Promise<void> {
    params = { ...params, inputFiles: params.inputFiles.map(f => (f.type == "mtz" ? { ...f, maps: showMainMapsOnly(f.maps) } : f)) };

    // start-up settings must be set before the element is attached
    moorhen.registerMoorhenWebComponent();
    const element = document.createElement("moorhen-web-component") as MoorhenBundle.MoorhenWebComponent;
    element.urlPrefix = urlPrefix;
    element.monomerLibraryPath = monomerLibrary;
    element.allowScripting = false;
    element.disableFileUploads = true;
    // open on Moorhen's "Model Building" scene (its settings, and molecules drawn as bonds) instead of "General"
    element.startupScene = "Model Building";
    if (options.viewOnly) element.viewOnly = true;
    else
        element.backupStorage = moorhen.createCallbackBackupStorage({
            save: saveBackupCallback,
            load: loadBackupCallback,
            remove: removeBackupCallback,
            list: loadBackupList,
        });
    // fill the iframe: no default body margin, no page scrollbars
    const root = document.getElementById(rootId)!;
    document.documentElement.style.height = "100%";
    document.body.style.cssText += "height:100%;margin:0;overflow:hidden;";
    root.style.height = "100%";
    element.style.height = "100%";
    root.appendChild(element);
    const instance = await element.getMoorhenInstance();

    if (options.jobHost) {
        moorhenInstance = instance; // used by onExit (Exit menu entry and jsCoFE's 'call_exit' message)
        if (params.preferences) await instance.preferences.import(params.preferences);
        instance.preferences.onChange(savePreferencesCallback);
        instance.menuSystem?.addMainMenu({
            type: "action",
            label: "Exit",
            icon: "MatSymLogout",
            action: onExit,
        });
    }

    if (params.mode == "view-update") {
        // dictionaries (and maps given as files) once; structures and MTZ files are loaded and kept up to date
        // by startUpdates, as the job may not have written them yet
        const updatable = params.inputFiles.filter((f): f is UpdatableInput => f.type == "pdb" || f.type == "mtz");
        await loadInputFiles(
            instance,
            params.inputFiles.filter(f => f.type != "pdb" && f.type != "mtz")
        );
        const legend = params.inputFiles.find((f): f is Extract<InputFile, { type: "legend" }> => f.type == "legend");
        startUpdates(
            instance,
            updatable,
            params.interval && params.interval > 0 ? params.interval : defaultUpdateInterval,
            params.no_data_msg ?? "",
            legend?.args[0] ?? null
        );
        return;
    }

    await loadInputFiles(instance, params.inputFiles);
    // what changes from now on is saved on exit (getCloudExitData)
    if (options.jobHost) moorhen.trackCloudChanges(instance);
    // after loading: loading centres on the last molecule
    moorhen.restoreCloudView(instance, params.viewSettings);
}

function runWebCoot(params: WebCootParams): void {
    sf_meta = params.sf_meta;
    const options: LaunchOptions = { viewOnly: !!params.mode?.startsWith("view"), jobHost: true };

    BACKUPS = [];

    if (!params.wdirURL) {
        launchApp(params, options);
        return;
    }

    // work directory URL given, find and load backups
    const wdirURL = params.wdirURL;
    fetchFile(
        wdirURL + "/" + backupsFPath,
        text => {
            // Get the backups list
            try {
                BACKUPS = JSON.parse(text);
            } catch (e) {
                BACKUPS = [];
            }
            // Load backups in the background, without waiting. Slightly risky but
            // should work given webcoot start-up times. Rewrite this in case of
            // problems
            BACKUPS.forEach((backup, backupNo) => {
                if (!backup.data)
                    fetchFile(
                        wdirURL + "/" + backupFPrefix + backup.serNo,
                        txt => {
                            backup.data = txt;
                        },
                        null,
                        () => alert("Backup #" + backupNo + " could not be obtained")
                    );
            });
            // start WebCoot
            launchApp(params, options);
        },
        null,
        () => {
            alert("WebCoot backup directory not found. Backups are not available.");
            launchApp(params, options);
        }
    );
}

/**
 * "F,PHI,F,PHI,..." -> MtzMapRequest[], read as GemmiMol does: pairs 1, 3, ... are maps, 2, 4, ...
 * difference maps, and an empty F skips a pair. Empty labels: undefined, Moorhen detects the maps.
 */
function mtzMaps(labels: string | undefined): MtzMapRequest[] | undefined {
    if (!labels) return undefined;
    const list = labels.split(",").map(s => s.trim());
    const maps: MtzMapRequest[] = [];
    for (let n = 0; n + 1 < list.length; n += 2) {
        if (!list[n]) continue;
        maps.push({ columns: { F: list[n], PHI: list[n + 1] }, isDifference: n % 4 == 2 });
    }
    if (maps.length > 0) maps[0].active = true;
    return maps;
}

/** webcoot_viewer.html (GemmiMol replacement): view-only, no jsCoFE job behind it */
async function runWebCootViewer(params: WebCootViewerParams): Promise<void> {
    const inputFiles: InputFile[] = [];
    if (params.lib_uri) inputFiles.push({ type: "ligand", url: params.lib_uri, codes: [] });
    if (params.xyz_uri) inputFiles.push({ type: "pdb", url: params.xyz_uri });
    if (params.mtz_uri) inputFiles.push({ type: "mtz", url: params.mtz_uri, maps: mtzMaps(params.mapLabels) });
    if (params.map_uri) inputFiles.push({ type: "map", url: params.map_uri });
    if (params.diffmap_uri) inputFiles.push({ type: "map", url: params.diffmap_uri, isDifference: true });
    await launchApp({ mode: "view", inputFiles, sf_meta: null }, { viewOnly: true, jobHost: false });
}

// called by jsCoFE / webcoot_viewer.html from an inline script in the page
window.runWebCoot = runWebCoot;
window.runWebCootViewer = runWebCootViewer;
