ALTER TABLE "strap_skills" DROP CONSTRAINT "strap_skills_byte_count_check";--> statement-breakpoint
ALTER TABLE "strap_skills" DROP CONSTRAINT "strap_skills_files_check";--> statement-breakpoint
ALTER TABLE "strap_skills" ADD CONSTRAINT "strap_skills_byte_count_check" CHECK ((byte_count >= 1) AND (byte_count <= 10485760));--> statement-breakpoint
ALTER TABLE "strap_skills" ADD CONSTRAINT "strap_skills_files_check" CHECK ((jsonb_typeof(files) = 'array'::text) AND ((jsonb_array_length(files) >= 1) AND (jsonb_array_length(files) <= 512)) AND (octet_length((files)::text) <= 25165824));