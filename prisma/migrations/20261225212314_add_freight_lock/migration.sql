-- CreateTable
CREATE TABLE "freight_locks" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "holderId" TEXT NOT NULL,
    "weightKg" DECIMAL(10,2) NOT NULL,
    "volumeCm3" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "freight_locks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "freight_locks_tripId_idx" ON "freight_locks"("tripId");

-- CreateIndex
CREATE INDEX "freight_locks_expiresAt_idx" ON "freight_locks"("expiresAt");

-- AddForeignKey
ALTER TABLE "freight_locks" ADD CONSTRAINT "freight_locks_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "trips"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
