'use strict';
// Offline PLZ-Vorsilben -> Bundesland-Zuordnung.
//
// v0.8.4: Übernimmt die frühere Overpass-basierte Ortssuche. Wenn Adressen
// nicht geocodet werden konnten, wird das wahrscheinliche Bundesland OFFLINE
// aus der PLZ-Vorsilbe (erste 2 Ziffern) bestimmt und ein fehlendes
// Bundesland (Geofabrik) zum Nachladen angeboten – ohne Online-Dienst.
//
// Grenze-PLZ-Vorsilben gehören zu ZWEI (oder mehr) Bundesländern, z. B.
//   07xxx = Thüringen + Sachsen
//   38xxx = Niedersachsen + Sachsen-Anhalt
//   14xxx = Berlin + Brandenburg
// Für solche Vorsilben werden alle Kandidaten geliefert – der Nutzer wählt.
//
// Basis: Postleitregionen (erste 2 Ziffern der PLZ), Stand 1993,
// de.wikipedia.org/wiki/Liste_der_Postleitregionen_in_Deutschland.
// Die Slugs entsprechen exakt den BUNDESLAENDER-Slugs in src/main/services.js.
//
// Reines Node.js, kein Electron -> headless testbar.

// PLZ-Vorsilbe (erste 2 Ziffern) -> Geofabrik-Slugs der möglichen Bundesländer.
// Aufsteigend nach Vorsilbe. Mehrere Slugs = Grenze-Vorsilbe (Nutzer wählt).
const PLZ_PREFIXES = {
  // Sachsen (Dresden, Bautzen, Leipzig, Chemnitz, Vogtland/Zwickau)
  '01': ['sachsen'],
  '02': ['sachsen'],
  '04': ['sachsen'],
  '08': ['sachsen'],
  '09': ['sachsen'],
  // Brandenburg (Lausitz: Cottbus, Guben, Spremberg)
  '03': ['brandenburg'],
  // Sachsen-Anhalt (Halle, Dessau-Roßlau, Quedlinburg, Zeitz)
  '06': ['sachsen-anhalt'],
  // Thüringen (+ Sachsen an der Grenze: nur 079 = Pausa-Mühltroff/Elsterberg).
  // Die 3-stellige Verfeinerung (PLZ_REGIONS_3DIGIT) löst die Mehrdeutigkeit
  // auf: 073–078 = Thüringen, 079 = Thüringen + Sachsen.
  '07': ['thueringen', 'sachsen'],
  // Berlin (Innenstadt, Bundesinstitutionen, Süd/Südost, Nord)
  '10': ['berlin'],
  '11': ['berlin'],
  '12': ['berlin'],
  '13': ['berlin'],
  // Berlin (Südwest) + Brandenburg (Potsdam, Rathenow, Luckenwalde)
  '14': ['berlin', 'brandenburg'],
  // Brandenburg (Frankfurt/Oder, Oranienburg, Eberswalde)
  '15': ['brandenburg'],
  '16': ['brandenburg'],
  // Mecklenburg-Vorpommern (Neubrandenburg, Rostock, Schwerin)
  '17': ['mecklenburg-vorpommern'],
  '18': ['mecklenburg-vorpommern'],
  '19': ['mecklenburg-vorpommern'],
  // Hamburg (Mitte, Süd/Ost + Umland, Nord/West)
  '20': ['hamburg'],
  // Hamburg (Süd/Ost) + Niedersachsen (Lüneburg, Buxtehude, Stade)
  '21': ['hamburg', 'niedersachsen'],
  // Hamburg (Nord/West) + Schleswig-Holstein (Wedel, Norderstedt)
  '22': ['hamburg', 'schleswig-holstein'],
  // Schleswig-Holstein (Lübeck) + Mecklenburg-Vorpommern (Wismar)
  '23': ['schleswig-holstein', 'mecklenburg-vorpommern'],
  // Schleswig-Holstein (Kiel, Flensburg, Neumünster)
  '24': ['schleswig-holstein'],
  // Schleswig-Holstein (Westküste) + Niedersachsen (Elmshorn)
  '25': ['schleswig-holstein', 'niedersachsen'],
  // Niedersachsen (Oldenburg, Wilhelmshaven, Emden, Aurich)
  '26': ['niedersachsen'],
  // Niedersachsen (Cuxhaven, Delmenhorst) + Bremen (Bremerhaven)
  '27': ['niedersachsen', 'bremen'],
  // Bremen (Stadt) + Niedersachsen (Umgebung)
  '28': ['bremen', 'niedersachsen'],
  // Niedersachsen (Celle, Uelzen, Salzwedel, Soltau)
  '29': ['niedersachsen'],
  // Niedersachsen (Hannover + Umland, Hameln, Hildesheim)
  '30': ['niedersachsen'],
  '31': ['niedersachsen'],
  // Nordrhein-Westfalen (Herford, Minden, Detmold / Bielefeld, Paderborn)
  '32': ['nordrhein-westfalen'],
  '33': ['nordrhein-westfalen'],
  // Hessen (Kassel, Gießen, Marburg, Fulda)
  '34': ['hessen'],
  '35': ['hessen'],
  '36': ['hessen'],
  // Hessen (Eschwege) + Niedersachsen (Göttingen, Höxter)
  '37': ['hessen', 'niedersachsen'],
  // Niedersachsen (Braunschweig, Wolfsburg) + Sachsen-Anhalt (Halberstadt, Wernigerode)
  '38': ['niedersachsen', 'sachsen-anhalt'],
  // Sachsen-Anhalt (Magdeburg, Stendal, Staßfurt)
  '39': ['sachsen-anhalt'],
  // Nordrhein-Westfalen (Düsseldorf, Mönchengladbach, Wuppertal)
  '40': ['nordrhein-westfalen'],
  '41': ['nordrhein-westfalen'],
  '42': ['nordrhein-westfalen'],
  // Nordrhein-Westfalen (Dortmund, Essen, Oberhausen, Duisburg, Münster)
  '44': ['nordrhein-westfalen'],
  '45': ['nordrhein-westfalen'],
  '46': ['nordrhein-westfalen'],
  '47': ['nordrhein-westfalen'],
  '48': ['nordrhein-westfalen'],
  // Niedersachsen (Osnabrück, Lingen, Meppen)
  '49': ['niedersachsen'],
  // Nordrhein-Westfalen (Köln, Aachen, Bonn)
  '50': ['nordrhein-westfalen'],
  // Nordrhein-Westfalen (Köln rechtsrheinisch, Leverkusen) + Rheinland-Pfalz (Friesenhagen)
  '51': ['nordrhein-westfalen', 'rheinland-pfalz'],
  '52': ['nordrhein-westfalen'],
  '53': ['nordrhein-westfalen'],
  // Rheinland-Pfalz (Trier, Mainz, Koblenz)
  '54': ['rheinland-pfalz'],
  '55': ['rheinland-pfalz'],
  '56': ['rheinland-pfalz'],
  // Nordrhein-Westfalen (Siegen) + Rheinland-Pfalz (Altenkirchen/Westerwald)
  '57': ['nordrhein-westfalen', 'rheinland-pfalz'],
  // Nordrhein-Westfalen (Hagen, Hamm)
  '58': ['nordrhein-westfalen'],
  '59': ['nordrhein-westfalen'],
  // Hessen (Frankfurt, Taunus, Aschaffenburg, Hanau, Offenbach)
  '60': ['hessen'],
  '61': ['hessen'],
  '63': ['hessen'],
  // Hessen (Darmstadt, Wiesbaden)
  '64': ['hessen'],
  '65': ['hessen'],
  // Saarland (Saarbrücken, Neunkirchen, Homburg, Pirmasens)
  '66': ['saarland'],
  // Rheinland-Pfalz (Ludwigshafen, Kaiserslautern, Worms, Speyer)
  '67': ['rheinland-pfalz'],
  // Baden-Württemberg (Mannheim, Heidelberg)
  '68': ['baden-wuerttemberg'],
  '69': ['baden-wuerttemberg'],
  // Baden-Württemberg (Stuttgart, Tübingen, Heilbronn, Pforzheim, Karlsruhe, Freiburg)
  '70': ['baden-wuerttemberg'],
  '71': ['baden-wuerttemberg'],
  '72': ['baden-wuerttemberg'],
  '73': ['baden-wuerttemberg'],
  '74': ['baden-wuerttemberg'],
  '75': ['baden-wuerttemberg'],
  '76': ['baden-wuerttemberg'],
  '77': ['baden-wuerttemberg'],
  '78': ['baden-wuerttemberg'],
  '79': ['baden-wuerttemberg'],
  // Bayern (München, Rosenheim, Landshut, Augsburg, Kempten)
  '80': ['bayern'],
  '81': ['bayern'],
  '82': ['bayern'],
  '83': ['bayern'],
  '84': ['bayern'],
  '85': ['bayern'],
  '86': ['bayern'],
  '87': ['bayern'],
  // Baden-Württemberg (Friedrichshafen, Ulm)
  '88': ['baden-wuerttemberg'],
  '89': ['baden-wuerttemberg'],
  // Bayern (Nürnberg, Amberg, Regensburg, Passau, Bayreuth, Bamberg, Würzburg)
  '90': ['bayern'],
  '91': ['bayern'],
  '92': ['bayern'],
  '93': ['bayern'],
  '94': ['bayern'],
  '95': ['bayern'],
  '96': ['bayern'],
  '97': ['bayern'],
  // Thüringen (Suhl, Ilmenau, Meiningen / Erfurt, Weimar, Eisenach, Nordhausen)
  '98': ['thueringen'],
  '99': ['thueringen'],
};

// v0.8.10: 3-STELLIGE Verfeinerung für Grenze-Vorsilben (erste 3 Ziffern).
//
// Die 2-stellige Vorsilbe ist zu grob: z. B. 07xxx = Thüringen + Sachsen.
// Aber die meisten 3-stelligen Regionen sind REIN ein Bundesland – nur
// einzelne liegen an der Grenze. Beispiel 07 (Nutzer-Report 04.12.2026):
//   07646 Laasdorf (Thüringen) triggerte das Nachladen von SACHSEN, weil
//   07xxx auf beide Bundesländer mappt. Tatsächlich ist 076 (Eisenberg)
//   rein Thüringen – nur 079 (Pausa-Mühltroff/Elsterberg) ist geteilt.
//
// Die Tabelle listet die 3-stelligen Regionen, die REIN ein Bundesland
// sind (einzelner Slug). Regionen, die NICHT in der Tabelle stehen, fallen
// auf "beide" zurück (wie bisher, Nutzer wählt) – das ist sicher, weil es
// nie ein falsches einzelnes Bundesland liefert. So wird die Mehrdeutigkeit
// dort aufgelöst, wo wir sicher sind, und sonst konserviert.
//
// Basis: OSM-Postleitregionen (boundary=postal_code), Stand 2026.
const PLZ_REGIONS_3DIGIT = {
  // 07 = Thüringen + Sachsen: 073–078 (Saalfeld, Rudolstadt, Gera,
  // Eisenberg, Jena, Neustadt/Orla) sind rein Thüringen. 079 (Pausa-
  // Mühltroff, Elsterberg) ist geteilt -> nicht in der Tabelle -> beide.
  '073': ['thueringen'], '074': ['thueringen'], '075': ['thueringen'],
  '076': ['thueringen'], '077': ['thueringen'], '078': ['thueringen'],
  // 14 = Berlin + Brandenburg: 140–143 (Berlin Südwest) Berlin,
  // 144–146 (Potsdam, Rathenow, Luckenwalde) Brandenburg.
  '140': ['berlin'], '141': ['berlin'], '142': ['berlin'], '143': ['berlin'],
  '144': ['brandenburg'], '145': ['brandenburg'], '146': ['brandenburg'],
  // 21 = Hamburg + Niedersachsen: 210–211 (Hamburg) Hamburg,
  // 212–217 (Lüneburg, Buxtehude, Stade) Niedersachsen.
  '210': ['hamburg'], '211': ['hamburg'],
  '212': ['niedersachsen'], '213': ['niedersachsen'], '214': ['niedersachsen'],
  '215': ['niedersachsen'], '216': ['niedersachsen'], '217': ['niedersachsen'],
  // 22 = Hamburg + Schleswig-Holstein: 220–227 (Hamburg) Hamburg,
  // 228–229 (Norderstedt, Wedel) Schleswig-Holstein.
  '220': ['hamburg'], '221': ['hamburg'], '222': ['hamburg'], '223': ['hamburg'],
  '224': ['hamburg'], '225': ['hamburg'], '226': ['hamburg'], '227': ['hamburg'],
  '228': ['schleswig-holstein'], '229': ['schleswig-holstein'],
  // 23 = Schleswig-Holstein + Mecklenburg-Vorpommern: 230–238 (Lübeck) SH,
  // 239 (Wismar) Mecklenburg-Vorpommern.
  '230': ['schleswig-holstein'], '231': ['schleswig-holstein'],
  '232': ['schleswig-holstein'], '233': ['schleswig-holstein'],
  '234': ['schleswig-holstein'], '235': ['schleswig-holstein'],
  '236': ['schleswig-holstein'], '237': ['schleswig-holstein'],
  '238': ['schleswig-holstein'],
  '239': ['mecklenburg-vorpommern'],
  // 25 = Schleswig-Holstein + Niedersachsen: 250–254, 256–259 (Hamburg
  // West/Süd, Pinneberg) SH, 255 (Elmshorn) Niedersachsen.
  '250': ['schleswig-holstein'], '251': ['schleswig-holstein'],
  '252': ['schleswig-holstein'], '253': ['schleswig-holstein'],
  '254': ['schleswig-holstein'],
  '255': ['niedersachsen'],
  '256': ['schleswig-holstein'], '257': ['schleswig-holstein'],
  '258': ['schleswig-holstein'], '259': ['schleswig-holstein'],
  // 27 = Niedersachsen + Bremen: 270–274, 276–279 (Cuxhaven, Delmenhorst)
  // Niedersachsen, 275 (Bremerhaven) Bremen.
  '270': ['niedersachsen'], '271': ['niedersachsen'], '272': ['niedersachsen'],
  '273': ['niedersachsen'], '274': ['niedersachsen'],
  '275': ['bremen'],
  '276': ['niedersachsen'], '277': ['niedersachsen'], '278': ['niedersachsen'],
  '279': ['niedersachsen'],
  // 28 = Bremen + Niedersachsen: 281 (Bremen Stadt) Bremen,
  // 282–289 (Umgebung) Niedersachsen.
  '281': ['bremen'],
  '282': ['niedersachsen'], '283': ['niedersachsen'], '284': ['niedersachsen'],
  '285': ['niedersachsen'], '286': ['niedersachsen'], '287': ['niedersachsen'],
  '288': ['niedersachsen'], '289': ['niedersachsen'],
  // 37 = Hessen + Niedersachsen: 370–374 (Kassel, Göttingen-West) Hessen,
  // 375–377 (Göttingen, Höxter) Niedersachsen.
  '370': ['hessen'], '371': ['hessen'], '372': ['hessen'], '373': ['hessen'],
  '374': ['hessen'],
  '375': ['niedersachsen'], '376': ['niedersachsen'], '377': ['niedersachsen'],
  // 38 = Niedersachsen + Sachsen-Anhalt: 381–383 (Braunschweig, Wolfsburg,
  // Gifhorn) Niedersachsen, 384–388 (Halberstadt, Wernigerode, Stendal)
  // Sachsen-Anhalt.
  '381': ['niedersachsen'], '382': ['niedersachsen'], '383': ['niedersachsen'],
  '384': ['sachsen-anhalt'], '385': ['sachsen-anhalt'], '386': ['sachsen-anhalt'],
  '387': ['sachsen-anhalt'], '388': ['sachsen-anhalt'],
  // 51 = Nordrhein-Westfalen + Rheinland-Pfalz: 510–514 (Köln rechtsrheinisch,
  // Leverkusen) NRW, 515 (Friesenhagen) Rheinland-Pfalz.
  '510': ['nordrhein-westfalen'], '511': ['nordrhein-westfalen'],
  '512': ['nordrhein-westfalen'], '513': ['nordrhein-westfalen'],
  '514': ['nordrhein-westfalen'],
  '515': ['rheinland-pfalz'],
  // 57 = Nordrhein-Westfalen + Rheinland-Pfalz: 570–574 (Siegen) NRW,
  // 575 (Altenkirchen/Westerwald) Rheinland-Pfalz.
  '570': ['nordrhein-westfalen'], '571': ['nordrhein-westfalen'],
  '572': ['nordrhein-westfalen'], '573': ['nordrhein-westfalen'],
  '574': ['nordrhein-westfalen'],
  '575': ['rheinland-pfalz'],
};

// Liefert die Geofabrik-Slugs der Bundesländer, die zu einer PLZ passen.
// -> [slug, ...] (leer, wenn die PLZ ungültig oder unbekannt ist).
//
// v0.8.10: Grenze-Vorsilben (mehrere Slugs) werden per 3-stelliger Region
// verfeinert (PLZ_REGIONS_3DIGIT). Liegt die 3-stellige Region in der
// Tabelle, liefert sie das (eindeutige) Bundesland. Liegt sie NICHT in der
// Tabelle, wird konservativ auf "beide" zurückgefallen (Nutzer wählt) –
// das liefert nie ein falsches einzelnes Bundesland. So wird z. B.
// 07646 (076) korrekt auf Thüringen aufgelöst statt auf Thüringen+Sachsen,
// während 079xx (geteilt) beide liefert.
function slugsForPlz(plz) {
  if (plz == null) return [];
  const s = String(plz).trim();
  if (!/^\d{5}$/.test(s)) return [];
  const two = s.slice(0, 2);
  const slugs = PLZ_PREFIXES[two];
  if (!slugs || slugs.length === 0) return [];
  // Eindeutige Vorsilbe: direkt liefern.
  if (slugs.length === 1) return slugs;
  // Grenze-Vorsilbe: 3-stellige Verfeinerung.
  const three = s.slice(0, 3);
  const refined = PLZ_REGIONS_3DIGIT[three];
  if (refined) return refined;
  // 3-stellige Region nicht in der Tabelle -> konservativ "beide" (Nutzer
  // wählt). Nie ein falsches einzelnes Bundesland.
  return slugs;
}

module.exports = { slugsForPlz, PLZ_PREFIXES, PLZ_REGIONS_3DIGIT };
