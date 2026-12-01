export const DEVELOPMENT_FIRST_CLOSE_MS = 1796061660000;
export const DEVELOPMENT_EXPECTED_CASH = '1099252513';
export const DEVELOPMENT_MINIMUM_EDGE_BPS = 45;
export const DEVELOPMENT_COOLDOWN_MINUTES = 5;
export const DEVELOPMENT_SCHEDULE = [
  [149,"buy",100],
  [257,"sell",100],
  [270,"buy",100],
  [337,"sell",100],
  [470,"buy",100],
  [515,"sell",100],
  [535,"buy",60],
  [678,"sell",60],
  [760,"buy",60],
  [843,"sell",60],
  [865,"buy",78],
  [933,"sell",78],
  [971,"buy",54],
  [1029,"sell",54],
  [1237,"buy",100],
  [1249,"sell",100],
  [1276,"buy",74],
  [1316,"sell",74],
] as const;
export const DEVELOPMENT_ROUND_TRIPS = [
  [149, 257, 189],
  [270, 337, 124],
  [470, 515, 157],
  [535, 678, 60],
  [760, 843, 60],
  [865, 933, 78],
  [971, 1029, 54],
  [1237, 1249, 151],
  [1276, 1316, 74],
] as const;
