import {
  IsInt,
  IsArray,
  IsNotEmpty,
  Min,
  Max,
  ArrayMaxSize,
} from "class-validator";

export class SaveAnnotationsDto {
  @IsInt()
  @Min(0)
  @Max(500)
  @IsNotEmpty()
  page: number;

  @IsArray()
  @ArrayMaxSize(1000)
  @IsNotEmpty()
  annotations: any[];
}
