// User configuration for opencode-activity-box.
//
// The schema and the file plumbing live in display-options.mjs (one module
// owns the defaults, precedence and the atomic write); this file keeps the
// historical import path for the model pin. Settings live in
// $XDG_CONFIG_HOME/opencode/plugin-options/opencode-activity-box.json, with
// ~/.config as a read fallback and an adjacent options.json for a
// self-contained checkout. No real options file is shipped with the plugin;
// options.example.json documents the shape.

export {
  userOptionsPath,
  legacyOptionsPath,
  readOptionsFile,
  readOptionsModel,
  readDisplayOptions,
  saveDisplayOptions,
  activityModelRows,
  activityModelRowFor,
  activityModelVariants,
  composeActivityModel,
  saveActivityModel,
} from "./display-options.mjs"
