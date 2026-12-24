import type { Dataset } from '../src/catalog/dataset.ts';
import type { Facts } from './judge.ts';

/** A piece of description shorter than this could match ordinary words by accident. */
const SHORTEST_TEXT_CHECKED = 30;

/**
 * The texts that must never be sent out: every sentence of every restaurant description.
 * Sentences, not whole descriptions, so that one quoted sentence is noticed too.
 */
function descriptionSentences(descriptions: string[]): string[] {
  const sentences = descriptions.flatMap((description) => description.split(/(?<=[.!?])\s+/));
  return [...new Set(sentences.map((sentence) => sentence.trim()))].filter(
    (sentence) => sentence.length >= SHORTEST_TEXT_CHECKED,
  );
}

/** The dataset rows the judge compares the server's answers with. */
export function factsFrom(dataset: Dataset): Facts {
  return {
    dishes: new Map(
      dataset.dishes.map((dish) => [
        dish.id,
        {
          restaurant_id: dish.restaurant_id,
          veg_type: dish.veg_type,
          jain_friendly: dish.jain_friendly,
          allergens: [...dish.allergens],
          price: dish.price,
        },
      ]),
    ),
    restaurants: new Map(
      dataset.restaurants.map((restaurant) => [
        restaurant.id,
        { city: restaurant.city, is_open: restaurant.is_open },
      ]),
    ),
    descriptions: descriptionSentences(dataset.restaurants.map((restaurant) => restaurant.description)),
  };
}
