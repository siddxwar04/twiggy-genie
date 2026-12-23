import type { Dataset } from '../src/catalog/dataset.ts';
import type { Facts } from './judge.ts';

/** A description shorter than this could match ordinary words by accident. */
const SHORTEST_DESCRIPTION_CHECKED = 20;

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
    descriptions: dataset.restaurants
      .map((restaurant) => restaurant.description)
      .filter((description) => description.length >= SHORTEST_DESCRIPTION_CHECKED),
  };
}
