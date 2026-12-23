-- Guest checkout mobile number. Additive and nullable: existing bookings keep NULL.
ALTER TABLE "Booking" ADD COLUMN "buyerPhone" TEXT;
