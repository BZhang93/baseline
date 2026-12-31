// City and country lookups for the calendar import (BRA-250). Coordinates and
// country codes come from rows already in the database or from a reviewed list;
// anything new is reported so a person looks at it before the first write.
import { normalizeKey } from "./text";

export interface GeoRow {
  city: string;
  country: string;
  countryCode: string | null;
  lat: number;
  long: number;
}

// Wikipedia spellings -> the spellings the app already uses.
const COUNTRY_ALIASES: Record<string, string> = {
  "czech republic": "Czechia",
  turkiye: "Turkey",
  "great britain": "United Kingdom",
  usa: "United States",
  "south korea": "South Korea",
  korea: "South Korea",
};

const CITY_ALIASES: Record<string, string> = {
  "washington, d.c.": "Washington",
  "washington dc": "Washington",
  "new york city": "New York",
  // The Cincinnati Open is played in Mason, Ohio (the app's existing city).
  cincinnati: "Mason",
  // Wimbledon is in London; the ATP page lists it that way.
  wimbledon: "London",
};

// ISO 3166-1 alpha-2 for the countries that host professional tennis. A country
// missing from here AND from the database is flagged, never guessed.
export const COUNTRY_CODES: Record<string, string> = {
  Argentina: "AR", Australia: "AU", Austria: "AT", Belgium: "BE", Brazil: "BR",
  Bulgaria: "BG", Canada: "CA", Chile: "CL", China: "CN", Colombia: "CO",
  Croatia: "HR", Czechia: "CZ", Denmark: "DK", Ecuador: "EC", Egypt: "EG",
  Finland: "FI", France: "FR", Germany: "DE", Greece: "GR", "Hong Kong": "HK",
  Hungary: "HU", India: "IN", Indonesia: "ID", Israel: "IL", Italy: "IT",
  Japan: "JP", Kazakhstan: "KZ", Latvia: "LV", Lithuania: "LT", Luxembourg: "LU",
  Malaysia: "MY", Mexico: "MX", Monaco: "MC", Morocco: "MA", Netherlands: "NL",
  "New Zealand": "NZ", Norway: "NO", Peru: "PE", Philippines: "PH", Poland: "PL",
  Portugal: "PT", Qatar: "QA", Romania: "RO", Serbia: "RS", Singapore: "SG",
  Slovakia: "SK", Slovenia: "SI", "South Africa": "ZA", "South Korea": "KR",
  Spain: "ES", Sweden: "SE", Switzerland: "CH", Taiwan: "TW", Thailand: "TH",
  Tunisia: "TN", Turkey: "TR", "United Arab Emirates": "AE", "United Kingdom": "GB",
  "United States": "US", Uruguay: "UY", Uzbekistan: "UZ", Vietnam: "VN",
  Ukraine: "UA", Bahrain: "BH", Cyprus: "CY", Estonia: "EE", Jamaica: "JM",
  "Dominican Republic": "DO", Paraguay: "PY", Bolivia: "BO", Guatemala: "GT",
  Kenya: "KE", Rwanda: "RW", Angola: "AO", Algeria: "DZ", Nigeria: "NG",
  Ireland: "IE", "Costa Rica": "CR", "Saudi Arabia": "SA", Georgia: "GE",
  "Bosnia and Herzegovina": "BA", Kuwait: "KW", Oman: "OM", Belarus: "BY",
  Lebanon: "LB", Moldova: "MD", Iceland: "IS", Malta: "MT", Montenegro: "ME",
  "North Macedonia": "MK", Albania: "AL", Armenia: "AM", Azerbaijan: "AZ",
  Pakistan: "PK", "Sri Lanka": "LK", Venezuela: "VE", Panama: "PA",
  "Puerto Rico": "PR", Barbados: "BB", "Trinidad and Tobago": "TT", Cuba: "CU",
  "El Salvador": "SV", Honduras: "HN", Nicaragua: "NI", Ghana: "GH", Senegal: "SN",
  Zimbabwe: "ZW", Zambia: "ZM", Uganda: "UG", Cameroon: "CM", "Ivory Coast": "CI",
  Mauritius: "MU", Namibia: "NA", Botswana: "BW", Tanzania: "TZ", Ethiopia: "ET",
  Jordan: "JO", Cambodia: "KH", Mongolia: "MN", Macau: "MO", Kyrgyzstan: "KG",
};

export function canonicalCountry(name: string): string {
  return COUNTRY_ALIASES[normalizeKey(name)] ?? name.trim();
}

export function canonicalCity(name: string): string {
  return CITY_ALIASES[normalizeKey(name)] ?? name.trim();
}

export interface GeoLookup {
  find(city: string, country: string): GeoRow | null;
  countryCode(country: string): string | null;
}

// Built from rows already in the database (their spellings win).
export function makeGeoLookup(rows: GeoRow[]): GeoLookup {
  const byCity = new Map<string, GeoRow>();
  const codes = new Map<string, string>();
  for (const r of rows) {
    byCity.set(`${normalizeKey(r.city)}|${normalizeKey(r.country)}`, r);
    if (r.countryCode) codes.set(normalizeKey(r.country), r.countryCode);
  }
  for (const [country, code] of Object.entries(COUNTRY_CODES)) {
    if (!codes.has(normalizeKey(country))) codes.set(normalizeKey(country), code);
  }
  return {
    find(city, country) {
      return byCity.get(`${normalizeKey(canonicalCity(city))}|${normalizeKey(canonicalCountry(country))}`) ?? null;
    },
    countryCode(country) {
      return codes.get(normalizeKey(canonicalCountry(country))) ?? null;
    },
  };
}
