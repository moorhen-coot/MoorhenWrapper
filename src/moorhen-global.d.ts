/*
 * The `moorhen` global defined by moorhen.js (UMD library "moorhen", built from src/ccp4cloud.ts),
 * used by the jsCoFE host script webcoot.ts.
 */
import type * as MoorhenBundle from "./ccp4cloud";

declare global {
    const moorhen: typeof MoorhenBundle;
}
