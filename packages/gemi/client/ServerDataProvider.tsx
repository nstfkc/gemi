import { createContext, type PropsWithChildren } from "react";
import type { Translations } from "./I18nContext";
import type { User } from "../auth/types";
import type { ThemeData } from "./theme";

type Data = Record<string, any>;

export interface ServerDataContextValue {
  /**
   * The routes of this page's part of the app, not all of them (`RoutePart`).
   * What is outside comes with the navigation that needs it.
   */
  routeManifest: Record<string, string[]>;
  /** The id of that part. */
  part?: string;
  /** Patterns of the part a more specific route outside it could answer. */
  looseRoutes?: string[];
  pageData: Record<string, Record<string, Data>>;
  breadcrumbs: Record<string, { label: string; href: string }>;
  prefetchedData: Record<string, Data>;
  router: {
    pathname: string;
    params: Record<string, any>;
    currentPath: string;
    is404: boolean;
    /** The view chain the document was rendered with. */
    views?: string[];
    /** The version of the routes, with `this.dynamic(...)`. */
    version?: string;
    searchParams: string;
    urlLocaleSegment: string | null;
    /** The `route.domains` group the page was served under; `null` without `route.domains`. */
    domain?: {
      host: string;
      group: string;
      params: Record<string, string>;
      custom: boolean;
      root: string;
      origin: string;
    } | null;
  };
  i18n: {
    dictionary: Translations;
    currentLocale: string;
    supportedLocales: string[];
    defaultLocale: string;
    /** The IANA zone dates are formatted in, resolved on the server. */
    timeZone?: string;
    /** The direction the locale is written in, resolved on the server. */
    dir?: "ltr" | "rtl";
    /** `"off"` when these views are out of locale routing (`ViewRouteConfig.localeRouting`). */
    localeRouting?: "off";
  };
  auth: {
    user: User;
  };
  /**
   * Evaluated features for this request: `key -> boolean`, nothing else.
   *
   * Never the targeting or the reason a feature resolved the way it did — those
   * stay on the server. Read through `useFeature` rather than directly.
   */
  features: Record<string, boolean>;
  /** The theme cookie as the server read it; `null` when these views run no theme script. */
  theme?: ThemeData | null;
  __csrf: string;
  cssManifest: Record<string, string[]>;
  /** Built chunk URLs per view name, for warming a navigation's imports. */
  modulePreloadManifest: Record<string, string[]>;
  /** The client build's asset base, when it is not `/`. */
  assetBase?: string;
  meta: any;
  appId: string;
  /**
   * The client build this document was rendered for. A `.json` navigation
   * answered by another build (`x-gemi-build`) loads the page in full (#1056).
   * Absent in dev and in tests.
   */
  buildId?: string;
  /** Route patterns of the part declared `.static()`; absent when it has none. */
  staticRoutes?: string[];
}

export const ServerDataContext = createContext({} as ServerDataContextValue);

interface ServerDataProviderProps {
  value?: ServerDataContextValue;
}

export const ServerDataProvider = (
  props: PropsWithChildren<ServerDataProviderProps>,
) => {
  let _value = props.value;
  // Server
  if (props.value) {
    _value = props.value;
  } else {
    // Client
    _value = (window as any).__GEMI_DATA__;
  }

  return (
    <ServerDataContext.Provider value={_value}>
      {props.children}
    </ServerDataContext.Provider>
  );
};
