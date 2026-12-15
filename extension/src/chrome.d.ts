declare const chrome: {
  action: {onClicked: {addListener(callback: (tab: {id?: number; url?: string}) => void): void}};
  storage: {
    session: {
      get(key: string): Promise<Record<string, unknown>>;
      set(values: Record<string, unknown>): Promise<void>;
      remove(key: string): Promise<void>;
    };
    local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(values: Record<string, unknown>): Promise<void>;
    };
  };
  permissions: {
    request(permissions: {origins: string[]}): Promise<boolean>;
    contains(permissions: {origins: string[]}): Promise<boolean>;
  };
  sidePanel: {
    setOptions(options: {tabId: number; path?: string; enabled: boolean}): Promise<void>;
    open(options: {tabId: number}): Promise<void>;
  };
  tabs: {
    query(options: {url?: string; active?: boolean; currentWindow?: boolean}): Promise<{id?: number; url?: string}[]>;
    update(id: number, options: {active: boolean}): Promise<unknown>;
    create(options: {url: string}): Promise<unknown>;
    getCurrent(): Promise<{id?: number}>;
  };
  runtime: {getURL(path: string): string};
  tabCapture: {getMediaStreamId(options: {targetTabId: number; consumerTabId: number}): Promise<string>};
};
