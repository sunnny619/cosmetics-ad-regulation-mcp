import { z } from 'zod';

// Product codes and rules mirror cosmetics-ad-review src/shared/contracts/types.ts (PRODUCT_TYPES, FUNCTIONAL_TYPES,
// product()). Keep the two in step: the agent sends the same product object to both services.

export const PRODUCT_TYPES = [
  'infant_care', 'bath', 'cleansing', 'eye_makeup', 'fragrance',
  'hair_coloring', 'color_makeup', 'hair_care', 'nail_care', 'shaving',
  'skin_care', 'deodorant', 'hair_removal', 'etc',
] as const;

export const FUNCTIONAL_TYPES = [
  'non_functional', 'whitening', 'wrinkle_improvement', 'uv_protection',
  'hair_coloring', 'hair_removal', 'hair_loss_relief', 'acne_prone_skin_relief',
  'skin_barrier_itch_relief', 'stretch_mark_redness_relief',
] as const;

export type ProductType = (typeof PRODUCT_TYPES)[number];
export type FunctionalType = (typeof FUNCTIONAL_TYPES)[number];

export interface ProductInfo {
  name: string;
  type: ProductType;
  functional_types: FunctionalType[];
}

/** Same rules as product(): known codes, at least one functional code, no duplicates, non_functional only alone. */
export const productSchema = z.object({
  name: z.string().min(1).regex(/\S/, '비어 있지 않은 문자열이 필요합니다.'),
  type: z.enum(PRODUCT_TYPES, '공통 제품 유형 코드가 필요합니다.'),
  functional_types: z.array(z.enum(FUNCTIONAL_TYPES, '지원하지 않는 기능성 코드입니다.'))
    .min(1, '하나 이상의 기능성 코드가 필요합니다.'),
}).strict().superRefine((product, context) => {
  const codes = product.functional_types;
  if (new Set(codes).size !== codes.length) {
    context.addIssue({ code: 'custom', path: ['functional_types'], message: '코드를 중복 선택할 수 없습니다.' });
  }
  if (codes.includes('non_functional') && codes.length !== 1) {
    context.addIssue({ code: 'custom', path: ['functional_types'], message: 'non_functional은 단독으로 사용합니다.' });
  }
});
