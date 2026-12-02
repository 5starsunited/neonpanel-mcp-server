/**
 * Amazon marketplaces the delivery monitor captures, and the delivery-message word lists
 * per language.
 *
 * Shared contract with clickhouse_etl/etl/delivery_monitor/markets.json (the Python worker
 * reads that file). tests/fixtures/delivery_monitor_markets.json is a copy of it and a test
 * fails when DELIVERY_MARKETS differs: change both together. Regex fragments work in Python
 * re and JavaScript (flags iu); the code adds Unicode word boundaries.
 */

export type MarketSpec = {
  country: string;
  name: string;
  se_domain: string;
  language_code: string;
  /** false = not in DataForSEO's documented language list yet; a region can override it. */
  language_verified: boolean;
};

export type LexiconSpec = {
  word_boundaries: boolean;
  months: Record<string, number>;
  weekdays: string[][];
  same_day: string[];
  tomorrow: string[];
  out_of_stock: string[];
  backorder: string[];
  fastest_split: string[];
};

export const DELIVERY_MARKETS: { markets: Record<string, MarketSpec>; lexicons: Record<string, LexiconSpec> } = {
  "markets": {
    "ATVPDKIKX0DER": {
      "country": "US",
      "name": "United States",
      "se_domain": "amazon.com",
      "language_code": "en_US",
      "language_verified": true
    },
    "A2EUQ1WTGCTBG2": {
      "country": "CA",
      "name": "Canada",
      "se_domain": "amazon.ca",
      "language_code": "en_CA",
      "language_verified": false
    },
    "A1AM78C64UM0Y8": {
      "country": "MX",
      "name": "Mexico",
      "se_domain": "amazon.com.mx",
      "language_code": "es_MX",
      "language_verified": true
    },
    "A2Q3Y263D00KWC": {
      "country": "BR",
      "name": "Brazil",
      "se_domain": "amazon.com.br",
      "language_code": "pt_BR",
      "language_verified": true
    },
    "A1F83G8C2ARO7P": {
      "country": "GB",
      "name": "United Kingdom",
      "se_domain": "amazon.co.uk",
      "language_code": "en_GB",
      "language_verified": true
    },
    "A28R8C7NBKEWEA": {
      "country": "IE",
      "name": "Ireland",
      "se_domain": "amazon.ie",
      "language_code": "en_GB",
      "language_verified": true
    },
    "A1PA6795UKMFR9": {
      "country": "DE",
      "name": "Germany",
      "se_domain": "amazon.de",
      "language_code": "de_DE",
      "language_verified": true
    },
    "A13V1IB3VIYZZH": {
      "country": "FR",
      "name": "France",
      "se_domain": "amazon.fr",
      "language_code": "fr_FR",
      "language_verified": true
    },
    "APJ6JRA9NG5V4": {
      "country": "IT",
      "name": "Italy",
      "se_domain": "amazon.it",
      "language_code": "it_IT",
      "language_verified": true
    },
    "A1RKKUPIHCS9HS": {
      "country": "ES",
      "name": "Spain",
      "se_domain": "amazon.es",
      "language_code": "es_ES",
      "language_verified": true
    },
    "A1805IZSGTT6HS": {
      "country": "NL",
      "name": "Netherlands",
      "se_domain": "amazon.nl",
      "language_code": "nl_NL",
      "language_verified": true
    },
    "AMEN7PMS3EDWL": {
      "country": "BE",
      "name": "Belgium",
      "se_domain": "amazon.com.be",
      "language_code": "fr_FR",
      "language_verified": true
    },
    "A1C3SOZRARQ6R3": {
      "country": "PL",
      "name": "Poland",
      "se_domain": "amazon.pl",
      "language_code": "pl_PL",
      "language_verified": true
    },
    "A2NODRKZP88ZB9": {
      "country": "SE",
      "name": "Sweden",
      "se_domain": "amazon.se",
      "language_code": "sv_SE",
      "language_verified": false
    },
    "A33AVAJ2PDY3EV": {
      "country": "TR",
      "name": "Turkey",
      "se_domain": "amazon.com.tr",
      "language_code": "tr_TR",
      "language_verified": true
    },
    "A2VIGQ35RCS4UG": {
      "country": "AE",
      "name": "United Arab Emirates",
      "se_domain": "amazon.ae",
      "language_code": "ar_AE",
      "language_verified": true
    },
    "A17E79C6D8DWNP": {
      "country": "SA",
      "name": "Saudi Arabia",
      "se_domain": "amazon.sa",
      "language_code": "ar_AE",
      "language_verified": true
    },
    "ARBP9OOSHTCHU": {
      "country": "EG",
      "name": "Egypt",
      "se_domain": "amazon.eg",
      "language_code": "ar_AE",
      "language_verified": true
    },
    "A21TJRUUN4KGV": {
      "country": "IN",
      "name": "India",
      "se_domain": "amazon.in",
      "language_code": "en_IN",
      "language_verified": true
    },
    "A1VC38T7YXB528": {
      "country": "JP",
      "name": "Japan",
      "se_domain": "amazon.co.jp",
      "language_code": "ja_JP",
      "language_verified": true
    },
    "A39IBJ37TRP1C6": {
      "country": "AU",
      "name": "Australia",
      "se_domain": "amazon.com.au",
      "language_code": "en_AU",
      "language_verified": true
    },
    "A19VAU5U5O7RUS": {
      "country": "SG",
      "name": "Singapore",
      "se_domain": "amazon.sg",
      "language_code": "en_SG",
      "language_verified": false
    }
  },
  "lexicons": {
    "en": {
      "word_boundaries": true,
      "months": {
        "jan": 1,
        "january": 1,
        "feb": 2,
        "february": 2,
        "mar": 3,
        "march": 3,
        "apr": 4,
        "april": 4,
        "may": 5,
        "jun": 6,
        "june": 6,
        "jul": 7,
        "july": 7,
        "aug": 8,
        "august": 8,
        "sep": 9,
        "sept": 9,
        "september": 9,
        "oct": 10,
        "october": 10,
        "nov": 11,
        "november": 11,
        "dec": 12,
        "december": 12
      },
      "weekdays": [
        [
          "monday"
        ],
        [
          "tuesday"
        ],
        [
          "wednesday"
        ],
        [
          "thursday"
        ],
        [
          "friday"
        ],
        [
          "saturday"
        ],
        [
          "sunday"
        ]
      ],
      "same_day": [
        "same[- ]day",
        "today",
        "overnight"
      ],
      "tomorrow": [
        "tomorrow"
      ],
      "out_of_stock": [
        "currently unavailable",
        "no featured offers? available"
      ],
      "backorder": [
        "usually ships within",
        "temporarily out of stock",
        "available to ship in",
        "ships? in \\d+\\s*(?:to|-)\\s*\\d+\\s*(?:days|weeks|months)",
        "pre-?order"
      ],
      "fastest_split": [
        "\\.\\s*or",
        "or fastest",
        "fastest delivery",
        "prime members get"
      ]
    },
    "de": {
      "word_boundaries": true,
      "months": {
        "jan": 1,
        "januar": 1,
        "jän": 1,
        "jänner": 1,
        "feb": 2,
        "februar": 2,
        "mär": 3,
        "märz": 3,
        "maerz": 3,
        "apr": 4,
        "april": 4,
        "mai": 5,
        "jun": 6,
        "juni": 6,
        "jul": 7,
        "juli": 7,
        "aug": 8,
        "august": 8,
        "sep": 9,
        "sept": 9,
        "september": 9,
        "okt": 10,
        "oktober": 10,
        "nov": 11,
        "november": 11,
        "dez": 12,
        "dezember": 12
      },
      "weekdays": [
        [
          "montag"
        ],
        [
          "dienstag"
        ],
        [
          "mittwoch"
        ],
        [
          "donnerstag"
        ],
        [
          "freitag"
        ],
        [
          "samstag",
          "sonnabend"
        ],
        [
          "sonntag"
        ]
      ],
      "same_day": [
        "heute",
        "am selben tag",
        "am gleichen tag",
        "same[- ]day"
      ],
      "tomorrow": [
        "morgen"
      ],
      "out_of_stock": [
        "derzeit nicht verfügbar",
        "keine empfohlenen angebote"
      ],
      "backorder": [
        "gewöhnlich versandfertig in",
        "vorübergehend nicht auf lager",
        "auf lager ab",
        "versandfertig in \\d+\\s*(?:bis|-)\\s*\\d+",
        "vorbestell\\w*"
      ],
      "fastest_split": [
        "\\.\\s*oder",
        "oder schnellste",
        "schnellste lieferung",
        "prime-mitglieder erhalten"
      ]
    },
    "fr": {
      "word_boundaries": true,
      "months": {
        "janv": 1,
        "janvier": 1,
        "févr": 2,
        "fevr": 2,
        "février": 2,
        "fevrier": 2,
        "mars": 3,
        "avr": 4,
        "avril": 4,
        "mai": 5,
        "juin": 6,
        "juil": 7,
        "juillet": 7,
        "août": 8,
        "aout": 8,
        "sept": 9,
        "septembre": 9,
        "oct": 10,
        "octobre": 10,
        "nov": 11,
        "novembre": 11,
        "déc": 12,
        "dec": 12,
        "décembre": 12,
        "decembre": 12
      },
      "weekdays": [
        [
          "lundi"
        ],
        [
          "mardi"
        ],
        [
          "mercredi"
        ],
        [
          "jeudi"
        ],
        [
          "vendredi"
        ],
        [
          "samedi"
        ],
        [
          "dimanche"
        ]
      ],
      "same_day": [
        "aujourd['’]hui",
        "le jour même",
        "même jour"
      ],
      "tomorrow": [
        "demain"
      ],
      "out_of_stock": [
        "actuellement indisponible",
        "aucune offre en vedette"
      ],
      "backorder": [
        "habituellement expédié sous",
        "temporairement en rupture de stock",
        "expédié sous \\d+\\s*(?:à|-)\\s*\\d+",
        "précommande",
        "pré-commande"
      ],
      "fastest_split": [
        "\\.\\s*ou",
        "livraison la plus rapide",
        "membres prime"
      ]
    },
    "it": {
      "word_boundaries": true,
      "months": {
        "gen": 1,
        "genn": 1,
        "gennaio": 1,
        "feb": 2,
        "febbraio": 2,
        "mar": 3,
        "marzo": 3,
        "apr": 4,
        "aprile": 4,
        "mag": 5,
        "maggio": 5,
        "giu": 6,
        "giugno": 6,
        "lug": 7,
        "luglio": 7,
        "ago": 8,
        "agosto": 8,
        "set": 9,
        "sett": 9,
        "settembre": 9,
        "ott": 10,
        "ottobre": 10,
        "nov": 11,
        "novembre": 11,
        "dic": 12,
        "dicembre": 12
      },
      "weekdays": [
        [
          "lunedì",
          "lunedi"
        ],
        [
          "martedì",
          "martedi"
        ],
        [
          "mercoledì",
          "mercoledi"
        ],
        [
          "giovedì",
          "giovedi"
        ],
        [
          "venerdì",
          "venerdi"
        ],
        [
          "sabato"
        ],
        [
          "domenica"
        ]
      ],
      "same_day": [
        "oggi",
        "in giornata",
        "stesso giorno"
      ],
      "tomorrow": [
        "domani"
      ],
      "out_of_stock": [
        "attualmente non disponibile",
        "nessuna offerta in evidenza"
      ],
      "backorder": [
        "generalmente spedito entro",
        "temporaneamente non disponibile",
        "disponibile per la spedizione in",
        "preordin\\w*"
      ],
      "fastest_split": [
        "\\.\\s*oppure",
        "consegna più rapida",
        "clienti prime",
        "membri prime"
      ]
    },
    "es": {
      "word_boundaries": true,
      "months": {
        "ene": 1,
        "enero": 1,
        "feb": 2,
        "febrero": 2,
        "mar": 3,
        "marzo": 3,
        "abr": 4,
        "abril": 4,
        "may": 5,
        "mayo": 5,
        "jun": 6,
        "junio": 6,
        "jul": 7,
        "julio": 7,
        "ago": 8,
        "agosto": 8,
        "sep": 9,
        "sept": 9,
        "set": 9,
        "septiembre": 9,
        "setiembre": 9,
        "oct": 10,
        "octubre": 10,
        "nov": 11,
        "noviembre": 11,
        "dic": 12,
        "diciembre": 12
      },
      "weekdays": [
        [
          "lunes"
        ],
        [
          "martes"
        ],
        [
          "miércoles",
          "miercoles"
        ],
        [
          "jueves"
        ],
        [
          "viernes"
        ],
        [
          "sábado",
          "sabado"
        ],
        [
          "domingo"
        ]
      ],
      "same_day": [
        "hoy",
        "mismo día",
        "mismo dia",
        "en el día"
      ],
      "tomorrow": [
        "mañana",
        "manana"
      ],
      "out_of_stock": [
        "no disponible por el momento",
        "actualmente no disponible",
        "no hay ofertas destacadas"
      ],
      "backorder": [
        "normalmente se envía en",
        "temporalmente sin stock",
        "temporalmente agotado",
        "preventa",
        "pre-venta"
      ],
      "fastest_split": [
        "\\.\\s*o",
        "entrega más rápida",
        "miembros prime",
        "clientes prime"
      ]
    },
    "pt": {
      "word_boundaries": true,
      "months": {
        "jan": 1,
        "janeiro": 1,
        "fev": 2,
        "fevereiro": 2,
        "mar": 3,
        "março": 3,
        "marco": 3,
        "abr": 4,
        "abril": 4,
        "mai": 5,
        "maio": 5,
        "jun": 6,
        "junho": 6,
        "jul": 7,
        "julho": 7,
        "ago": 8,
        "agosto": 8,
        "set": 9,
        "setembro": 9,
        "out": 10,
        "outubro": 10,
        "nov": 11,
        "novembro": 11,
        "dez": 12,
        "dezembro": 12
      },
      "weekdays": [
        [
          "segunda-feira",
          "segunda"
        ],
        [
          "terça-feira",
          "terca-feira",
          "terça",
          "terca"
        ],
        [
          "quarta-feira",
          "quarta"
        ],
        [
          "quinta-feira",
          "quinta"
        ],
        [
          "sexta-feira",
          "sexta"
        ],
        [
          "sábado",
          "sabado"
        ],
        [
          "domingo"
        ]
      ],
      "same_day": [
        "hoje",
        "no mesmo dia"
      ],
      "tomorrow": [
        "amanhã",
        "amanha"
      ],
      "out_of_stock": [
        "não disponível",
        "indisponível",
        "nenhuma oferta em destaque"
      ],
      "backorder": [
        "temporariamente fora de estoque",
        "geralmente enviado em",
        "pré-venda",
        "pre-venda"
      ],
      "fastest_split": [
        "\\.\\s*ou",
        "entrega mais rápida",
        "membros prime"
      ]
    },
    "nl": {
      "word_boundaries": true,
      "months": {
        "jan": 1,
        "januari": 1,
        "feb": 2,
        "februari": 2,
        "mrt": 3,
        "maart": 3,
        "apr": 4,
        "april": 4,
        "mei": 5,
        "jun": 6,
        "juni": 6,
        "jul": 7,
        "juli": 7,
        "aug": 8,
        "augustus": 8,
        "sep": 9,
        "sept": 9,
        "september": 9,
        "okt": 10,
        "oktober": 10,
        "nov": 11,
        "november": 11,
        "dec": 12,
        "december": 12
      },
      "weekdays": [
        [
          "maandag"
        ],
        [
          "dinsdag"
        ],
        [
          "woensdag"
        ],
        [
          "donderdag"
        ],
        [
          "vrijdag"
        ],
        [
          "zaterdag"
        ],
        [
          "zondag"
        ]
      ],
      "same_day": [
        "vandaag",
        "dezelfde dag"
      ],
      "tomorrow": [
        "morgen"
      ],
      "out_of_stock": [
        "momenteel niet verkrijgbaar",
        "geen aanbevolen aanbiedingen"
      ],
      "backorder": [
        "tijdelijk niet op voorraad",
        "wordt meestal verzonden binnen",
        "pre-?order",
        "voorbestel\\w*"
      ],
      "fastest_split": [
        "\\.\\s*of",
        "snelste bezorging",
        "prime-leden"
      ]
    },
    "pl": {
      "word_boundaries": true,
      "months": {
        "sty": 1,
        "stycznia": 1,
        "styczeń": 1,
        "lut": 2,
        "lutego": 2,
        "luty": 2,
        "mar": 3,
        "marca": 3,
        "marzec": 3,
        "kwi": 4,
        "kwietnia": 4,
        "kwiecień": 4,
        "maj": 5,
        "maja": 5,
        "cze": 6,
        "czerwca": 6,
        "czerwiec": 6,
        "lip": 7,
        "lipca": 7,
        "lipiec": 7,
        "sie": 8,
        "sierpnia": 8,
        "sierpień": 8,
        "wrz": 9,
        "września": 9,
        "wrzesień": 9,
        "paź": 10,
        "października": 10,
        "październik": 10,
        "lis": 11,
        "listopada": 11,
        "listopad": 11,
        "gru": 12,
        "grudnia": 12,
        "grudzień": 12
      },
      "weekdays": [
        [
          "poniedziałek"
        ],
        [
          "wtorek"
        ],
        [
          "środa",
          "środę"
        ],
        [
          "czwartek"
        ],
        [
          "piątek"
        ],
        [
          "sobota",
          "sobotę"
        ],
        [
          "niedziela",
          "niedzielę"
        ]
      ],
      "same_day": [
        "dzisiaj",
        "dziś",
        "tego samego dnia"
      ],
      "tomorrow": [
        "jutro"
      ],
      "out_of_stock": [
        "obecnie niedostępn\\w*",
        "brak polecanych ofert"
      ],
      "backorder": [
        "chwilowo niedostępn\\w*",
        "zwykle wysyłane w ciągu",
        "przedsprzedaż"
      ],
      "fastest_split": [
        "\\.\\s*lub",
        "najszybsza dostawa",
        "członkowie prime"
      ]
    },
    "sv": {
      "word_boundaries": true,
      "months": {
        "jan": 1,
        "januari": 1,
        "feb": 2,
        "februari": 2,
        "mar": 3,
        "mars": 3,
        "apr": 4,
        "april": 4,
        "maj": 5,
        "jun": 6,
        "juni": 6,
        "jul": 7,
        "juli": 7,
        "aug": 8,
        "augusti": 8,
        "sep": 9,
        "sept": 9,
        "september": 9,
        "okt": 10,
        "oktober": 10,
        "nov": 11,
        "november": 11,
        "dec": 12,
        "december": 12
      },
      "weekdays": [
        [
          "måndag"
        ],
        [
          "tisdag"
        ],
        [
          "onsdag"
        ],
        [
          "torsdag"
        ],
        [
          "fredag"
        ],
        [
          "lördag"
        ],
        [
          "söndag"
        ]
      ],
      "same_day": [
        "i dag",
        "idag",
        "samma dag"
      ],
      "tomorrow": [
        "i morgon",
        "imorgon"
      ],
      "out_of_stock": [
        "för närvarande inte tillgänglig",
        "inga utvalda erbjudanden"
      ],
      "backorder": [
        "tillfälligt slut i lager",
        "förbeställ\\w*"
      ],
      "fastest_split": [
        "\\.\\s*eller",
        "snabbaste leverans",
        "prime-medlemmar"
      ]
    },
    "tr": {
      "word_boundaries": true,
      "months": {
        "oca": 1,
        "ocak": 1,
        "şub": 2,
        "şubat": 2,
        "mar": 3,
        "mart": 3,
        "nis": 4,
        "nisan": 4,
        "may": 5,
        "mayıs": 5,
        "haz": 6,
        "haziran": 6,
        "tem": 7,
        "temmuz": 7,
        "ağu": 8,
        "ağustos": 8,
        "eyl": 9,
        "eylül": 9,
        "eki": 10,
        "ekim": 10,
        "kas": 11,
        "kasım": 11,
        "ara": 12,
        "aralık": 12
      },
      "weekdays": [
        [
          "pazartesi"
        ],
        [
          "salı"
        ],
        [
          "çarşamba"
        ],
        [
          "perşembe"
        ],
        [
          "cuma"
        ],
        [
          "cumartesi"
        ],
        [
          "pazar"
        ]
      ],
      "same_day": [
        "bugün",
        "aynı gün"
      ],
      "tomorrow": [
        "yarın"
      ],
      "out_of_stock": [
        "şu anda mevcut değil",
        "şu anda stokta yok"
      ],
      "backorder": [
        "geçici olarak stokta yok",
        "ön sipariş"
      ],
      "fastest_split": [
        "\\.\\s*veya",
        "en hızlı teslimat",
        "prime üyeleri"
      ]
    },
    "ja": {
      "word_boundaries": false,
      "months": {},
      "weekdays": [
        [
          "月曜日"
        ],
        [
          "火曜日"
        ],
        [
          "水曜日"
        ],
        [
          "木曜日"
        ],
        [
          "金曜日"
        ],
        [
          "土曜日"
        ],
        [
          "日曜日"
        ]
      ],
      "same_day": [
        "今日",
        "本日",
        "当日"
      ],
      "tomorrow": [
        "明日"
      ],
      "out_of_stock": [
        "現在在庫切れです",
        "現在お取り扱いできません"
      ],
      "backorder": [
        "一時的に在庫切れ",
        "通常\\d+[~～〜]\\d+[日週か]",
        "予約商品"
      ],
      "fastest_split": [
        "または",
        "最短"
      ]
    }
  }
};

export const US_MARKETPLACE_ID = 'ATVPDKIKX0DER';

export type Market = MarketSpec & { marketplace_id: string };

/** '' is US: rows written before marketplaces existed are US. */
export function marketFor(marketplaceId: string | null | undefined): Market | null {
  const id = marketplaceId || US_MARKETPLACE_ID;
  const m = DELIVERY_MARKETS.markets[id];
  return m ? { ...m, marketplace_id: id } : null;
}

export function supportedMarketplaceIds(): string[] {
  return Object.keys(DELIVERY_MARKETS.markets);
}

// --- compiled word lists ---------------------------------------------------------------------

export type Lexicon = {
  language: string;
  months: Map<string, number>;
  weekdays: string[][];
  sameDay: RegExp;
  tomorrow: RegExp;
  outOfStock: RegExp;
  backorder: RegExp;
  fastestSplit: RegExp;
  weekday: RegExp;
  monthDay: RegExp | null;
  dayMonth: RegExp | null;
};

// Python's (?<!\w) / (?!\w) with Unicode \w.
const LO = '(?<![\\p{L}\\p{N}\\p{M}_])';
const HI = '(?![\\p{L}\\p{N}\\p{M}_])';

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alt = (words: string[]) => [...words].sort((a, b) => b.length - a.length).join('|');

function compile(language: string, spec: LexiconSpec): Lexicon {
  const [lo, hi] = spec.word_boundaries ? [LO, HI] : ['', ''];
  const words = (fragments: string[], flags = 'iu') => new RegExp(`${lo}(?:${fragments.join('|')})${hi}`, flags);
  const months = new Map(Object.entries(spec.months).map(([k, v]) => [k.toLowerCase(), Number(v)] as [string, number]));
  const weekdays = spec.weekdays.map((names) => names.map((n) => n.toLowerCase()));
  const monthAlt = alt(Array.from(months.keys()).map(escape));
  return {
    language,
    months,
    weekdays,
    sameDay: words(spec.same_day, 'giu'),
    tomorrow: words(spec.tomorrow, 'giu'),
    outOfStock: words(spec.out_of_stock),
    backorder: words(spec.backorder),
    fastestSplit: words(spec.fastest_split),
    weekday: new RegExp(`${lo}(${alt(weekdays.flat().map(escape))})${hi}`, 'giu'),
    monthDay: months.size ? new RegExp(`${lo}(${monthAlt})\\.?\\s+(\\d{1,2})${hi}`, 'giu') : null,
    dayMonth: months.size ? new RegExp(`${lo}(\\d{1,2})\\.?\\s+(?:de\\s+)?(${monthAlt})\\.?${hi}`, 'giu') : null,
  };
}

export const LEXICONS: Record<string, Lexicon> = Object.fromEntries(
  Object.entries(DELIVERY_MARKETS.lexicons).map(([lang, spec]) => [lang, compile(lang, spec)]),
);
export const ENGLISH = LEXICONS.en;

/** 'de_DE' -> German. Unknown or missing languages (Arabic, ...) fall back to English. */
export function lexiconFor(languageCode: string | null | undefined): Lexicon {
  const lang = (languageCode || 'en').replace('-', '_').split('_')[0].toLowerCase();
  return LEXICONS[lang] ?? ENGLISH;
}

export function monthNumber(lex: Lexicon, name: string): number {
  return lex.months.get(name.toLowerCase().replace(/\.$/, '')) ?? 0;
}

export function weekdayIndex(lex: Lexicon, name: string): number {
  const low = name.toLowerCase();
  return lex.weekdays.findIndex((names) => names.includes(low));
}

const JP_DATE = /(\d{1,2})\s*月\s*(\d{1,2})\s*日/gu;

/** [start, end, month, day] for every explicit calendar date in text. */
export function iterDates(lex: Lexicon, text: string): Array<[number, number, number, number]> {
  const out: Array<[number, number, number, number]> = [];
  if (lex.monthDay) for (const m of text.matchAll(lex.monthDay)) out.push([m.index!, m.index! + m[0].length, monthNumber(lex, m[1]), Number(m[2])]);
  if (lex.dayMonth) for (const m of text.matchAll(lex.dayMonth)) out.push([m.index!, m.index! + m[0].length, monthNumber(lex, m[2]), Number(m[1])]);
  for (const m of text.matchAll(JP_DATE)) out.push([m.index!, m.index! + m[0].length, Number(m[1]), Number(m[2])]);
  return out;
}

// --- marketplace input ---------------------------------------------------------------------------

const COUNTRY_ALIASES: Record<string, string> = { UK: 'GB' };

/** 'US', 'uk', 'GB', 'A1PA6795UKMFR9', 'amazon.de' -> marketplace id; null when not supported. */
export function resolveMarket(token: string): Market | null {
  const t = token.trim();
  if (!t) return null;
  const upper = t.toUpperCase();
  const country = COUNTRY_ALIASES[upper] ?? upper;
  const domain = t.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  for (const [id, m] of Object.entries(DELIVERY_MARKETS.markets)) {
    if (id.toUpperCase() === upper || m.country === country || m.se_domain === domain) return { ...m, marketplace_id: id };
  }
  return null;
}

export function supportedMarketsText(): string {
  return Object.values(DELIVERY_MARKETS.markets)
    .map((m) => m.country)
    .join(', ');
}
