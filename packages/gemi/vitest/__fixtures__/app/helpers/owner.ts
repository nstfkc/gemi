// A type with no runtime value. A controller helper method that takes it as its
// first param must keep the annotation: rewriting it to `new OwnerKey()` would
// make the controller fail to load (#1445).
export type OwnerKey = { storeId: string } | { customStoreId: number };
