-- A Shipping and Delivery page, edited by the admin like the other site pages, with its own search and share
-- text. Adds enum values only; nothing in this migration uses them.
ALTER TYPE "SitePageSlug" ADD VALUE IF NOT EXISTS 'SHIPPING';
ALTER TYPE "PageSeoSlug" ADD VALUE IF NOT EXISTS 'SHIPPING';
