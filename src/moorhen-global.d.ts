/*
 * The `moorhen` global defined by moorhen.js (UMD library "moorhen", built from src/ccp4cloud.ts),
 * used by the jsCoFE host scripts webcoot.ts and webcoot_viewer.ts.
 */
import type * as MoorhenBundle from "./ccp4cloud";

declare global {
    const moorhen: typeof MoorhenBundle;
}
