/** A repeatable human name for one observed run or native helper. */
const given = [
  "Alex", "Amara", "Ari", "Asher", "Avery", "Bailey", "Blair", "Bryn", "Cameron", "Casey", "Charlie", "Clara",
  "Cleo", "Dara", "Devon", "Drew", "Eden", "Eli", "Ellis", "Emery", "Emil", "Erin", "Esme", "Eva",
  "Felix", "Finn", "Flora", "Freya", "Gabe", "Gia", "Harper", "Hazel", "Hugo", "Iris", "Isaac", "Ivy",
  "Jade", "Jamie", "Jasper", "Jesse", "Jules", "Kai", "Kit", "Lena", "Leo", "Luca", "Mara", "Maya",
  "Micah", "Mila", "Mira", "Morgan", "Nico", "Nina", "Noah", "Noor", "Nova", "Ollie", "Orion", "Oscar",
  "Parker", "Pax", "Quinn", "Rae", "Reese", "Remy", "Riley", "Robin", "Rowan", "Ruby", "Sage", "Sam",
  "Sasha", "Skye", "Sloane", "Sol", "Talia", "Tess", "Theo", "Toby", "Uma", "Val", "Vera", "Wren",
];
const family = [
  "Adler", "Arden", "Ash", "Avery", "Baird", "Baker", "Banks", "Bell", "Bennett", "Blake", "Bloom", "Brooks",
  "Burke", "Byrne", "Campbell", "Carter", "Chen", "Clarke", "Cole", "Collins", "Cooper", "Cruz", "Dane", "Davis",
  "Ellis", "Ember", "Evans", "Fable", "Fenn", "Fisher", "Flynn", "Ford", "Frost", "Garcia", "Gray", "Green",
  "Hale", "Hart", "Hayes", "Holland", "Holt", "Hughes", "Ivers", "James", "Jensen", "Jordan", "Keller", "Kim",
  "Lane", "Lee", "Lewis", "Lin", "Lowe", "Marin", "Marsh", "Miller", "Moon", "Morgan", "Moss", "Nash",
  "North", "Oak", "Ortega", "Parks", "Patel", "Perry", "Pierce", "Price", "Quill", "Reed", "Reyes", "Rivera",
  "Ross", "Rowe", "Shaw", "Silva", "Singh", "Stone", "Taylor", "Vale", "Walker", "Wells", "West", "Wong",
];

function hash(value: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619) >>> 0;
  return h;
}

export function personName(workerId: string): string {
  const a = hash(workerId, 2166136261);
  const b = hash(workerId, 0x85ebca6b);
  const first = given[a % given.length];
  const last = family[b % family.length];
  const initial = String.fromCharCode(65 + ((Math.floor(a / given.length) ^ (b >>> 16)) % 26));
  return `${first} ${initial}. ${last}`;
}

export function waitingAgentName(workerId: string): string | undefined {
  return workerId.startsWith("multica-wait:") ? personName(workerId) : undefined;
}
