import { IsNumber, IsArray, IsNotEmpty } from 'class-validator';

export class SaveAnnotationsDto {
    @IsNumber()
    @IsNotEmpty()
    page: number;

    @IsArray()
    @IsNotEmpty()
    annotations: any[];
}
