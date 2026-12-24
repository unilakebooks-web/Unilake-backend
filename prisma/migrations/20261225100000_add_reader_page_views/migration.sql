-- CreateTable
CREATE TABLE "reader_page_views" (
    "comicId" TEXT NOT NULL,
    "pageNumber" INTEGER NOT NULL,
    "day" DATE NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "reader_page_views_pkey" PRIMARY KEY ("comicId","pageNumber","day")
);

-- AddForeignKey
ALTER TABLE "reader_page_views" ADD CONSTRAINT "reader_page_views_comicId_fkey" FOREIGN KEY ("comicId") REFERENCES "comics"("id") ON DELETE CASCADE ON UPDATE CASCADE;

