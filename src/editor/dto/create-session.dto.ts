import { IsString, IsOptional, IsNotEmpty, Matches } from "class-validator";

export class CreateSessionDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^[a-zA-Z0-9_-]{1,64}$/)
  fileId: string;

  @IsString()
  @IsOptional()
  userId?: string;
}
