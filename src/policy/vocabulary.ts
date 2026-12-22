// The fixed vocabularies of the catalogue. Every value a user or a tool supplies is mapped
// onto these lists (or rejected) before it reaches the database.

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;
export type Allergen = (typeof ALLERGENS)[number];

export const CITIES = ['Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune'] as const;
export type City = (typeof CITIES)[number];

export const TOKEN_KINDS = ['web', 'eval'] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];
