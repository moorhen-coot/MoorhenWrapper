/*
 * CCP4 Cloud helpers for driving Moorhen directly (the parts of MoorhenWrapper that are CCP4 Cloud policy):
 * what is saved when the user exits, the view restored when the job is opened again, and keeping the files of
 * a running job up to date ('view-update' mode, startCloudUpdates).
 *
 * These are owned by CCP4 Cloud: change them as you need. From Moorhen 1.2.1 they only use Moorhen's public
 * API: `instance.files.loadFiles` / `loadMtz` / `replace` / `save` / `isModified`, `instance.dictionaries.list`,
 * `instance.userScene.getScene` / `setScene`, `instance.snackbar`, and the molecule fields `isLigand` and
 * `isMRSearchModel`.
 *
 * Only `moorhen/web-component` is used (one copy of Moorhen in the page).
 */
import type { MoorhenInstance, MtzMapRequest } from "moorhen/web-component";

/** A scene as Moorhen's session files save it (`instance.userScene.getScene`) */
type Scene = NonNullable<ReturnType<MoorhenInstance["userScene"]["getScene"]>>;

/**
 * The view as saved by CCP4 Cloud in view_settings.json: the camera (origin, zoom, rotation) and the settings of
 * the shown scene (lights, background, fog and clip, perspective, effects), in Moorhen's scene format.
 */
export type CloudViewData = {
    camera?: Scene["camera"];
    sections?: { sceneSettings?: NonNullable<Scene["sections"]>["sceneSettings"] };
};

/** view_settings.json as saved up to Moorhen 1.2.0, of which the camera is still read (restoreCloudView) */
type LegacyCloudViewData = { origin?: [number, number, number]; zoom?: number; quat4?: number[] };

/** What CCP4 Cloud's exit callback receives (MoorhenWrapper's ExitData) */
export type CloudExitData = {
    viewData: CloudViewData;
    molData: { molName: string; pdbData: string; mmcifData: string; isMRSearchModel: boolean }[];
    ligData: string[];
};

/**
 * Collect what CCP4 Cloud saves on exit:
 * - `viewData`: the camera and the scene settings (view_settings.json)
 * - `molData`: molecules whose atoms changed since they were loaded (`files.isModified`: undone back to the
 *   file, a molecule is not saved) and molecular-replacement search models, ligand molecules excluded.
 *   Coordinates as `files.save` gives them: PDB, and mmCIF followed by the dictionaries of the molecule's ligands
 * - `ligData`: the ligand dictionaries of the instance, one per compound and scope (`dictionaries.list`)
 */
export async function getCloudExitData(instance: MoorhenInstance): Promise<CloudExitData> {
    const selected = instance
        .getMoleculeList()
        .filter(molecule => !molecule.isLigand && (molecule.isMRSearchModel || instance.files.isModified(molecule.uniqueId)));
    const molData = await Promise.all(
        selected.map(async molecule => ({
            molName: molecule.name,
            pdbData: await instance.files.save(molecule.uniqueId, { format: "pdb" }),
            mmcifData: await instance.files.save(molecule.uniqueId, { format: "mmcif" }),
            isMRSearchModel: molecule.isMRSearchModel,
        }))
    );

    const ligData = [...new Set(instance.dictionaries.list().map(dictionary => dictionary.content))];

    // the view alone: not the representations, maps... of the scene, which name molecules of this session
    const scene = instance.userScene.getScene();
    const viewData: CloudViewData = { camera: scene?.camera, sections: { sceneSettings: scene?.sections?.sceneSettings } };

    return { viewData, molData, ligData };
}

/**
 * Restore a view saved by getCloudExitData (view_settings.json, passed back by CCP4 Cloud as `viewSettings`).
 * Call it after the input files are loaded: loading centres on the last molecule and would override the origin.
 * Of a file saved up to Moorhen 1.2.0 (another format), only the camera is restored.
 */
export async function restoreCloudView(instance: MoorhenInstance, viewData: CloudViewData | LegacyCloudViewData | null | undefined): Promise<void> {
    if (!viewData) {
        return;
    }
    let view: CloudViewData;
    if ("quat4" in viewData) {
        const { origin, zoom, quat4 } = viewData;
        if (!origin || zoom === undefined || !quat4) return;
        view = { camera: { origin, zoom, quat: quat4 } };
    } else {
        // only what is there: a missing section is kept as it is
        view = {};
        if ("camera" in viewData && viewData.camera) view.camera = viewData.camera;
        if ("sections" in viewData && viewData.sections?.sceneSettings) view.sections = { sceneSettings: viewData.sections.sceneSettings };
    }
    if (!(await instance.userScene.setScene(view))) {
        console.warn("The saved view could not be restored");
    }
}

/** A file startCloudUpdates follows: a structure, or an MTZ file with the maps to read from it; `url` must be absolute */
export type CloudUpdateInput = { type: "pdb"; url: string; name?: string } | { type: "mtz"; url: string; maps?: MtzMapRequest[] };

/*
 * 'view-update' mode (job report buttons of running jobs: Buccaneer, ModelCraft, FitWaters, SHELXE, CCP4Build).
 * The job rewrites its output files in place; every `interval` ms the structures and MTZ files are fetched again
 * and, when their contents changed, the molecule / maps are replaced in place (the view is kept).
 * The files may not exist yet when Moorhen opens, or be half-written when fetched: a file that cannot be
 * fetched or read is simply tried again on the next pass.
 */
type UpdateTracker = {
    input: CloudUpdateInput;
    uniqueIDs: string[]; // molecule / maps created from this input, empty until first loaded
    signature: string | null; // contents last loaded, see dataSignature
};

const defaultUpdateInterval = 5000;

function fileName(url: string): string {
    return decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
}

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
    const response = await fetch(url, { cache: "no-store" });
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

/**
 * Start following `inputs`, for as long as the page lives.
 * @param interval - Time between two passes, in ms (missing or 0: 5 s)
 * @param noDataMsg - Shown until the first structure or map is loaded ("": nothing)
 * @param legendURL - Absolute URL of the legend file, if any
 */
export function startCloudUpdates(
    instance: MoorhenInstance,
    inputs: CloudUpdateInput[],
    interval: number | undefined,
    noDataMsg: string,
    legendURL: string | null
): void {
    if (!interval || interval <= 0) interval = defaultUpdateInterval;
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
        const replaced = new Set<CloudUpdateInput["type"]>();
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
