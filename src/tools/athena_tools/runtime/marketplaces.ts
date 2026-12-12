const COUNTRY_MARKETPLACES: Record<string, [string, string]> = {
  US: ['Amazon.com', 'ATVPDKIKX0DER'],
  CA: ['Amazon.ca', 'A2EUQ1WTGCTBG2'],
  MX: ['Amazon.com.mx', 'A1AM78C64UM0Y8'],
  BR: ['Amazon.com.br', 'A2Q3Y263D00KWC'],
  UK: ['Amazon.co.uk', 'A1F83G8C2ARO7P'],
  GB: ['Amazon.co.uk', 'A1F83G8C2ARO7P'],
  DE: ['Amazon.de', 'A1PA6795UKMFR9'],
  FR: ['Amazon.fr', 'A13V1IB3VIYZZH'],
  IT: ['Amazon.it', 'APJ6JRA9NG5V4'],
  ES: ['Amazon.es', 'A1RKKUPIHCS9HS'],
  NL: ['Amazon.nl', 'A1805IZSGTT6HS'],
  SE: ['Amazon.se', 'A2NODRKZP88ZB9'],
  PL: ['Amazon.pl', 'A1C3SOZRARQ6R3'],
  BE: ['Amazon.com.be', 'AMEN7PMS3EDWL'],
  TR: ['Amazon.com.tr', 'A33AVAJ2PDY3EV'],
  EG: ['Amazon.eg', 'ARBP9OOSHTCHU'],
  SA: ['Amazon.sa', 'A17E79C6D8DWNP'],
  AE: ['Amazon.ae', 'A2VIGQ35RCS4UG'],
  IN: ['Amazon.in', 'A21TJRUUN4KGV'],
  SG: ['Amazon.sg', 'A19VAU5U5O7RUS'],
  JP: ['Amazon.co.jp', 'A1VC38T7YXB528'],
  AU: ['Amazon.com.au', 'A39IBJ37TRP1C6'],
};

const COUNTRY_BY_MARKETPLACE: Record<string, string> = Object.fromEntries(
  Object.entries(COUNTRY_MARKETPLACES).flatMap(([country, [name, id]]) => [
    [name.toLowerCase(), country],
    [id.toLowerCase(), country],
  ]),
);

export function expandMarketplaces(values: string[]): string[] {
  const expanded = new Set<string>();

  for (const rawValue of values) {
    const value = rawValue.trim();
    if (!value) continue;

    expanded.add(value);
    const normalized = value.toLowerCase();
    const country = COUNTRY_MARKETPLACES[value.toUpperCase()]
      ? value.toUpperCase()
      : COUNTRY_BY_MARKETPLACE[normalized];
    const marketplace = country ? COUNTRY_MARKETPLACES[country] : undefined;
    if (country && marketplace) {
      expanded.add(country);
      expanded.add(marketplace[0]);
      expanded.add(marketplace[1]);
    }
  }

  return Array.from(expanded);
}
