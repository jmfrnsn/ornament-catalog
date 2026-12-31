import type { Config } from "../config.js";
import type { HttpClient } from "../http/client.js";
import { GallicaAdapter } from "./archives/gallica.js";
import { InternetArchiveAdapter } from "./archives/internetarchive.js";
import { LocBooksAdapter, LocNewspapersAdapter, LocPhotosAdapter } from "./archives/loc.js";
import { ArticAdapter } from "./museums/artic.js";
import { ClevelandAdapter } from "./museums/cleveland.js";
import { MetAdapter } from "./museums/met.js";
import { RijksmuseumAdapter } from "./museums/rijksmuseum.js";
import { VamAdapter } from "./museums/vam.js";
import { OpenAlexAdapter } from "./openalex.js";
import { AdapterRegistry } from "./registry.js";
import type { SourceAdapter } from "./types.js";

/** Every automated source. A new source is one adapter file plus one line here. */
export function createAdapters(http: HttpClient, cfg: Pick<Config, "OPENALEX_API_KEY" | "OPENALEX_MAILTO" | "TOP_N_PER_SUBQUERY">): SourceAdapter[] {
  const perPage = cfg.TOP_N_PER_SUBQUERY;
  return [
    new OpenAlexAdapter({ http, apiKey: cfg.OPENALEX_API_KEY, mailto: cfg.OPENALEX_MAILTO, perPage }),
    new MetAdapter({ http, perPage }),
    new ArticAdapter({ http, perPage }),
    new ClevelandAdapter({ http, perPage }),
    new VamAdapter({ http, perPage }),
    new RijksmuseumAdapter({ http, perPage }),
    new InternetArchiveAdapter({ http, perPage }),
    new GallicaAdapter({ http, perPage }),
    new LocNewspapersAdapter({ http, perPage }),
    new LocPhotosAdapter({ http, perPage }),
    new LocBooksAdapter({ http, perPage }),
  ];
}

export function createRegistry(http: HttpClient, cfg: Parameters<typeof createAdapters>[1]): AdapterRegistry {
  return new AdapterRegistry(createAdapters(http, cfg));
}
