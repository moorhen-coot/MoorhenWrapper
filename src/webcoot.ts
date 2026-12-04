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
 *  Loaded by webcoot.html after moorhen.js, which defines the `moorhen` global.
 *  jsCoFE (common.tasks.webcoot.js) then calls the global `runWebCoot(params)`.
 */

import type * as MoorhenBundle from "./ccp4cloud";
import type { CloudBackup, CloudExitData, CloudViewData, MoorhenInstance, MtzMapRequest, StoredPreferences } from "./ccp4cloud";

// the `moorhen` global (moorhen.js) is declared in moorhen-global.d.ts
declare global {
    interface Window {
        runWebCoot: typeof runWebCoot;
    }
}

/** Input files, as built by common.tasks.webcoot.js */
type InputFile =
    | { type: "ligand"; url: string; codes: string[] } // dictionary; codes: monomers to create ([] = register only)
    | { type: "pdb"; url: string; name: string } // structure, the molecule is named 'name'
    | { type: "mtz"; url: string; maps: MtzMapRequest[] }; // all maps read from one MTZ file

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

type SavedFile = { fpath: string; data: string; report?: boolean };

const rootId = "root";
let sf_meta: unknown = null;
let urlPrefix = "js-lib/webCoot/MoorhenAssets";
// the jsCoFE server maps this path to $CLIBD_MON (CCP4 monomer library), see server.fe.communicate.js
let monomerLibrary = "js-lib/webCoot/MoorhenAssets/monomers";

// document.currentScript is only set while this script is first executed
const scriptParameter = document.currentScript?.getAttribute("data-parameter");
if (scriptParameter != null) {
    urlPrefix = scriptParameter + "/MoorhenAssets";
    monomerLibrary = scriptParameter + "/MoorhenAssets/monomers";
}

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

// The page is an about:srcdoc iframe: resolve URLs against document.baseURI (window.location is about:srcdoc)
function absoluteURL(url: string): string {
    return new URL(url, document.baseURI).href;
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
            if (f.type == "pdb") {
                // the molecule is named after the file name without its extension: keep the source's extension
                const ext = new URL(absoluteURL(f.url)).pathname.match(/\.(pdb|ent|cif|mmcif)$/i);
                load = instance.files.loadFiles(
                    { url: absoluteURL(f.url), filename: f.name + (ext ? ext[0] : ".pdb") },
                    "cloud"
                );
            } else if (f.type == "mtz") load = instance.files.loadMtz(absoluteURL(f.url), f.maps, "cloud");
            return load ? load.catch(err => console.log(err)) : null;
        })
    );
}

async function launchApp(params: WebCootParams): Promise<void> {
    // start-up settings must be set before the element is attached
    moorhen.registerMoorhenWebComponent();
    const element = document.createElement("moorhen-web-component") as MoorhenBundle.MoorhenWebComponent;
    element.urlPrefix = absoluteURL(urlPrefix);
    element.monomerLibraryPath = absoluteURL(monomerLibrary);
    element.allowScripting = false;
    element.disableFileUploads = true;
    if (params.mode?.startsWith("view")) element.viewOnly = true;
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
    moorhenInstance = instance; // used by onExit (Exit menu entry and jsCoFE's 'call_exit' message)
    instance.representation.defaultStyle = "CBs";

    if (params.preferences) await instance.preferences.import(params.preferences);
    instance.preferences.onChange(savePreferencesCallback);
    instance.menuSystem?.addMainMenu({
        type: "action",
        label: "Exit",
        icon: "MatSymLogout",
        action: onExit,
    });

    await loadInputFiles(instance, params.inputFiles);
    // after loading: loading centres on the last molecule
    moorhen.restoreCloudView(instance, params.viewSettings);
}

function runWebCoot(params: WebCootParams): void {
    sf_meta = params.sf_meta;

    BACKUPS = [];

    if (!params.wdirURL) {
        launchApp(params);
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
            launchApp(params);
        },
        null,
        () => {
            alert("WebCoot backup directory not found. Backups are not available.");
            launchApp(params);
        }
    );
}

// called by jsCoFE from an inline script in the page
window.runWebCoot = runWebCoot;
