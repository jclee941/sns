import * as runtime from "../runtime/omowright/index.js";
import { guardOmowright } from "./browser-engine-guard.mjs";

const guarded = guardOmowright(runtime, { env: process.env });
const omowright = {
  ...guarded,
  connect: (url, options = {}) => guarded.connect(url, { ...options, storageRoot: "/tmp/sns-browser" }),
};

export async function loadOmowright() {
  return { omowright };
}
