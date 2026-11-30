/*
 *  =================================================================
 *
 *  **** Module  :  webcoot_viewer.ts  (built to webcoot_viewer.js)
 *       ~~~~~~~~~
 *  **** Project :  jsCoFE - javascript-based Cloud Front End
 *       ~~~~~~~~~
 *  **** Content :  Moorhen view-only viewer (replaces GemmiMol)
 *       ~~~~~~~~~
 *
 *  =================================================================
 *
 *  Loaded by webcoot_viewer.html after moorhen.js, which defines the `moorhen` global.
 *  The page then calls the global `runWebCootViewer(params)` with the files to show.
 *  Moorhen's assets are found next to this script (<prefix>/MoorhenAssets).
 */

import type { MoorhenWebComponent, MtzMapRequest } from "./ccp4cloud";

declare global {
    interface Window {
        runWebCootViewer: typeof runWebCootViewer;
    }
}

/** What the viewer shows; empty strings are ignored (jsCoFE fills every template parameter) */
type WebCootViewerParams = {
    xyz_uri?: string; // structure (.pdb / .mmcif)
    lib_uri?: string; // ligand dictionary (.cif), registered as a whole
    ligands?: string[]; // custom ligand codes in lib_uri (GemmiMol needed them; Moorhen does not)
    map_uri?: string; // CCP4 map
    diffmap_uri?: string; // CCP4 difference map
    mtz_uri?: string; // MTZ file
    mapLabels?: string; // "F,PHI,F,PHI,...", see mtzMaps
};

// document.currentScript is only set while this script is first executed
const scriptURL = (document.currentScript as HTMLScriptElement | null)?.src ?? document.baseURI;
const prefix = new URL(".", scriptURL).href;

// The page is an about:blank iframe written by jsCoFE: resolve URLs against document.baseURI
function absoluteURL(url: string): string {
    return new URL(url, document.baseURI).href;
}

function fileName(url: string): string {
    return decodeURIComponent(new URL(absoluteURL(url)).pathname.split("/").pop() ?? "");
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

/** Moorhen reads a CCP4 map as a difference map when its file name contains "_diff.ccp4" */
function mapFile(url: string, isDifference: boolean): { url: string; filename: string } {
    const name = fileName(url);
    if (isDifference) return { url: absoluteURL(url), filename: name.replace(/\.[^.]*$/, "") + "_diff.ccp4" };
    return { url: absoluteURL(url), filename: /\.(map|mrc|ccp4)(\.gz)?$/i.test(name) ? name : name + ".map" };
}

async function runWebCootViewer(params: WebCootViewerParams): Promise<void> {
    moorhen.registerMoorhenWebComponent();
    const element = document.createElement("moorhen-web-component") as MoorhenWebComponent;
    element.urlPrefix = prefix + "MoorhenAssets";
    // the jsCoFE server maps this path to $CLIBD_MON (CCP4 monomer library), see webcoot.ts
    element.monomerLibraryPath = prefix + "baby-gru/monomers";
    element.viewOnly = true;
    element.allowScripting = false;
    element.disableFileUploads = true;
    // nothing to back up in a viewer: keep backups out of the jsCoFE origin's browser storage
    element.backupStorage = moorhen.createCallbackBackupStorage({
        save: async () => {},
        load: async () => undefined,
        remove: async () => {},
        list: async () => [],
    });
    // fill the iframe: no default body margin, no page scrollbars
    const root = document.getElementById("root")!;
    document.documentElement.style.height = "100%";
    document.body.style.cssText += "height:100%;margin:0;overflow:hidden;";
    root.style.height = "100%";
    element.style.height = "100%";
    root.appendChild(element);
    const instance = await element.getMoorhenInstance();
    instance.representation.defaultStyle = "CBs";

    // dictionary first, so that the structure loaded afterwards can use it
    if (params.lib_uri)
        await moorhen.loadCloudDictionary(instance, absoluteURL(params.lib_uri), []).catch(err => console.log(err));

    const loads: Promise<unknown>[] = [];
    if (params.xyz_uri)
        loads.push(instance.files.loadFiles({ url: absoluteURL(params.xyz_uri), filename: fileName(params.xyz_uri) }, "cloud"));
    if (params.mtz_uri) loads.push(instance.files.loadMtz(absoluteURL(params.mtz_uri), mtzMaps(params.mapLabels), "cloud"));
    if (params.map_uri) loads.push(instance.files.loadFiles(mapFile(params.map_uri, false), "cloud"));
    if (params.diffmap_uri) loads.push(instance.files.loadFiles(mapFile(params.diffmap_uri, true), "cloud"));
    await Promise.all(loads.map(load => load.catch(err => console.log(err))));
}

// called by webcoot_viewer.html from an inline script
window.runWebCootViewer = runWebCootViewer;
