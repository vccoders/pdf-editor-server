import { IsString, IsOptional, IsNotEmpty } from 'class-validator';

export class CreateSessionDto {
    @IsString()
    @IsNotEmpty()
    fileId: string;

    @IsString()
    @IsOptional()
    userId?: string;
}
