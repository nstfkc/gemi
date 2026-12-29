// What the mutation hooks load on first use (#915), in one chunk: the
// `error.list()` / `error.field(name)` helpers, which errors `<Form>` renders,
// the cache writes behind `updates` and `useSetQueryData()`, and invalidation
// by key (#1329). See `./mutationModules`.
export { isRenderedError, withMutationErrorHelpers } from "./mutationErrorHelpers";
export { applyQueryUpdates, invalidateQueries, writeQueryData } from "./queryUpdates";
