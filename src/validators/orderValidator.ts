import { z } from 'zod';

const text = (minimum: number, maximum: number) =>
  z
    .string()
    .trim()
    .min(minimum)
    .max(maximum)
    .refine(
      (value) =>
        !Array.from(value).some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || (code >= 127 && code <= 159);
        }),
      'Control characters are not allowed',
    );
const objectId = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/)
  .transform((id) => id.toLowerCase());
export const shippingSchema = z
  .object({
    firstName: text(1, 100),
    lastName: text(1, 100),
    address: text(5, 500),
    city: text(2, 100),
    postalCode: text(4, 20),
    phone: z
      .string()
      .trim()
      .regex(/^\+?[0-9]{10,15}$/),
  })
  .strict();
export const idempotencyKeySchema = z.uuid().transform((key) => key.toLowerCase());
export const orderSchema = z
  .object({
    shippingAddress: shippingSchema,
    paymentMethod: z.literal('COD'),
    acceptedCart: z
      .object({
        cartId: objectId,
        version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        items: z
          .array(
            z
              .object({
                productId: objectId,
                quantity: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
                unitPriceCentavos: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
              })
              .strict(),
          )
          .min(1)
          .max(100),
      })
      .strict(),
  })
  .strict();
export type CheckoutInput = z.infer<typeof orderSchema>;
